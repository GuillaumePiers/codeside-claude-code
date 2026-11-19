import * as path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { StatsCollector, familyOf, slashCommandOf } from './StatsCollector'
import { type DayRecord } from './StatsData'
import { StatsLedger } from './StatsLedger'
import { TranscriptTokens } from './TranscriptTokens'

type Json = Record<string, unknown>

/** 2026-08-26, 10:00 in the tests' zone (UTC). */
const START = Date.parse('2026-08-26T10:00:00Z')

describe('StatsCollector', () => {
  let now: number
  let ledger: StatsLedger
  let collector: StatsCollector

  beforeEach(() => {
    now = START
    ledger = new StatsLedger(undefined, () => {}, () => now)
    collector = new StatsCollector({
      ledger,
      tokens: new TranscriptTokens(ledger, () => '/nowhere/at/all', () => now),
      cwd: '/work/app',
      ide: 'VS Code',
      clock: () => now,
    })
  })

  afterEach(() => collector.dispose())

  const today = (): DayRecord => ledger.read((s) => s.projects.get(collector.projectKey)?.days.get('2026-08-26'))!

  const assistant = (...blocks: Json[]): Json => ({ type: 'assistant', message: { model: 'claude-opus-5', content: blocks } })
  const toolUse = (id: string, name: string, input: Json): Json => ({ type: 'tool_use', id, name, input })
  const results = (...blocks: Json[]): Json => ({ type: 'user', message: { content: blocks } })
  const result = (durationMs: number, extra: Json = {}): Json => ({ type: 'result', duration_ms: durationMs, ...extra })

  it('counts the lines of an edit that landed, and not of one that failed', () => {
    collector.noteEvent('t', assistant(
      toolUse('e1', 'Edit', { file_path: '/work/app/src/a.ts', old_string: 'a\nb', new_string: 'a\nB\nC' }),
      toolUse('e2', 'Write', { file_path: '/work/app/src/a.test.ts', content: 'x\ny\n' }),
      toolUse('e3', 'Edit', { file_path: '/work/app/src/c.ts', old_string: 'q', new_string: 'r' }),
      toolUse('r1', 'Read', { file_path: '/work/app/src/a.ts' }),
    ))
    collector.noteEvent('t', results(
      { type: 'tool_result', tool_use_id: 'e1' },
      { type: 'tool_result', tool_use_id: 'e2' },
      { type: 'tool_result', tool_use_id: 'e3', is_error: true },
      { type: 'tool_result', tool_use_id: 'r1' },
    ))
    collector.noteEvent('t', result(1_000))
    const day = today()
    expect(day.edits).toBe(2)
    expect(day.linesAdded).toBe(4)
    expect(day.linesRemoved).toBe(1)
    expect(day.biggestEdit).toBe(2)
    expect(day.files.size).toBe(2)
    expect(day.maxFilesInTurn).toBe(2)
    expect(day.testTurns).toBe(1)
    expect(Object.fromEntries(day.tools)).toEqual({ Edit: 2, Write: 1, Read: 1 })
    // No path is kept, only short hashes.
    expect([...day.files].some((file) => file.includes('/'))).toBe(false)
  })

  it("counts a single-line swap as the surgeon's, and the turn by its length and model", () => {
    collector.noteEvent('t', assistant(toolUse('e1', 'Edit', { file_path: 'a', old_string: 'x', new_string: 'y' })))
    collector.noteEvent('t', results({ type: 'tool_result', tool_use_id: 'e1' }))
    collector.noteEvent('t', result(11 * 60_000, { usage: { input_tokens: 5, output_tokens: 7, cache_read_input_tokens: 11, cache_creation_input_tokens: 13 } }))
    collector.noteEvent('t', result(2_000))
    const day = today()
    expect(day.singleLineEdits).toBe(1)
    expect(day.longTurns).toBe(1)
    expect(day.quickTurns).toBe(1)
    expect(day.longestTurnMillis).toBe(11 * 60_000)
    expect([day.tokensIn, day.tokensOut, day.tokensCacheRead, day.tokensCacheWrite]).toEqual([5, 7, 11, 13])
    expect(Object.fromEntries(day.models)).toEqual({ Opus: 2 })
  })

  it("keeps a turn the CLI closed with its own words with the model that worked", () => {
    collector.noteEvent('t', assistant())
    collector.noteEvent('t', { type: 'assistant', message: { model: '<synthetic>', content: [] } })
    collector.noteEvent('t', result(1_000))
    expect(Object.fromEntries(today().models)).toEqual({ Opus: 1 })
  })

  it('takes a turn\'s cost as what the running total grew by', () => {
    collector.noteEvent('t', result(1_000, { total_cost_usd: 0.5 }))
    collector.noteEvent('t', result(1_000, { total_cost_usd: 0.75 }))
    collector.noteEvent('t', { type: 'system', subtype: 'init', session_id: 'new-conversation' })
    collector.noteEvent('t', result(1_000, { total_cost_usd: 0.1 }))
    expect(today().cost).toBeCloseTo(0.85)
  })

  it('counts a finished task list once', () => {
    const todos = (...statuses: string[]): Json => assistant(toolUse(`t${Math.random()}`, 'TodoWrite', { todos: statuses.map((status) => ({ status })) }))
    collector.noteEvent('t', todos('completed', 'pending'))
    collector.noteEvent('t', todos('completed', 'completed'))
    collector.noteEvent('t', todos('completed', 'completed'))
    collector.noteEvent('t', todos('pending'))
    collector.noteEvent('t', todos('completed'))
    expect(today().todosDone).toBe(2)
  })

  it('counts the busiest hour of turns', () => {
    for (let i = 0; i < 4; i++) {
      collector.noteEvent('t', result(1_000))
      now += 25 * 60_000
    }
    expect(today().maxTurnsInHour).toBe(3)
  })

  it('counts a message by its hour, its images and its command', () => {
    now = Date.parse('2026-08-26T06:30:00Z')
    collector.notePrompt('t', '/compact please', 2)
    now = Date.parse('2026-08-26T01:00:00Z')
    collector.notePrompt('t', 'late', 0)
    const day = today()
    expect([day.prompts, day.earlyPrompts, day.latePrompts, day.attachments]).toEqual([2, 1, 1, 2])
    expect([...day.slash]).toEqual(['compact'])
  })

  it('counts a refused edit as turned down at the door, and an approved plan', () => {
    collector.notePermission('Edit', 'deny')
    collector.notePermission('Bash', 'deny')
    collector.notePermission('Bash', 'always')
    collector.notePlan('approve')
    collector.notePlan('keepPlanning')
    const day = today()
    expect([day.permissionsAsked, day.permissionsDenied, day.permissionsAllowed, day.editsRefused, day.plansApproved]).toEqual([3, 2, 1, 1, 1])
  })

  it('counts a window that ran out once however often the CLI repeats it', () => {
    const limit = (extra: Json = {}): Json => ({
      type: 'rate_limit_event',
      rate_limit_info: { status: 'rejected', rateLimitType: 'five_hour', resetsAt: START / 1000 + 3600, ...extra },
    })
    collector.noteEvent('t', limit())
    collector.noteEvent('t', limit())
    collector.noteEvent('t', limit({ isUsingOverage: true, resetsAt: START / 1000 + 7200 }))
    collector.noteEvent('t', limit({ rateLimitType: 'seven_day', resetsAt: START / 1000 + 9000 }))
    collector.noteEvent('t', limit({ resetsAt: START / 1000 - 10 }))
    expect(today().ranOutFiveHour).toBe(1)
  })

  it('does not count a tab nobody wrote in, and lets the keyboard lengthen a live chat only', () => {
    collector.noteClientEvent({ kind: 'activity', sessionId: 'empty' })
    expect(today().sessions).toBe(0)
    expect(today().longestSession).toBe(0)
    collector.noteEvent('alive', result(1_000))
    now += 60_000
    collector.noteClientEvent({ kind: 'activity', sessionId: 'alive' })
    expect(today().sessions).toBe(1)
    expect(today().longestSession).toBe(2)
  })

  it('counts a tab once a day, reading past conversations included', () => {
    collector.noteEvent('main', result(1_000))
    collector.notePrompt('main', 'more', 0)
    collector.noteResumed('main', 'past-one')
    collector.noteResumed('fresh', 'past-two')
    expect(today().sessions).toBe(2)
  })

  it("measures a conversation's length in its minutes, pauses left out", () => {
    collector.noteStatus('main', true)
    for (let i = 0; i < 30; i++) {
      now += 60_000
      collector.tick()
    }
    collector.noteStatus('main', false)
    now += 60 * 60_000
    collector.tick()
    collector.noteStatus('main', true)
    for (let i = 0; i < 5; i++) {
      now += 60_000
      collector.tick()
    }
    expect(today().longestSession).toBe(37)
  })

  it('lands the page\'s own counts where they belong', () => {
    collector.noteClientEvent({ kind: 'prompt', attachments: 2, quotes: 1 })
    collector.noteClientEvent({ kind: 'prompt', attachments: 0, quotes: 0 })
    collector.noteClientEvent({ kind: 'thanks', way: 'github' })
    collector.noteClientEvent({ kind: 'thanks', way: 'github' })
    collector.noteClientEvent({ kind: 'thanks', way: '' })
    const day = today()
    expect([day.attachments, day.quotes]).toEqual([2, 1])
    expect([...day.thanksWays]).toEqual(['github'])
  })

  it('lets through what it cannot read', () => {
    collector.noteEvent('t', { type: 'assistant', message: 'a bare string' })
    collector.noteEvent('t', { type: 'user' })
    expect(ledger.read((s) => s.projects.size)).toBe(0)
  })

  it('builds the payload the tab reads', () => {
    collector.noteEvent('main', result(1_000))
    collector.notePlugins(3)
    const payload = collector.payload() as Json & { days: Json[]; achievements: Json[]; projects: Json[] }
    expect(payload).toMatchObject({
      type: 'statistics',
      now: START,
      today: '2026-08-26',
      ide: 'VS Code',
      project: { key: collector.projectKey, name: path.basename('/work/app') },
      tokensReading: false,
      tokens: {},
    })
    expect(payload.days).toEqual([expect.objectContaining({ date: '2026-08-26', turns: 1, sessions: 1, plugins: 3, filesTouched: 0 })])
    expect(payload.days[0]).not.toHaveProperty('updatedAt')
    expect(payload.achievements).toHaveLength(42)
    expect(payload.achievements.find((a) => a.id === 'plugin-shelf')).toEqual({
      id: 'plugin-shelf', tier: 2, steps: 5, value: 3, target: 6, line: 3, earned: { 1: START, 2: START },
    })
    expect(payload.projects).toEqual([{ key: collector.projectKey, name: 'app', tokens: {} }])
  })
})

describe('the small readers', () => {
  it('know a model by its family', () => {
    expect(familyOf('claude-sonnet-5')).toBe('Sonnet')
    expect(familyOf('claude-opus-5-5')).toBe('Opus')
    expect(familyOf('something-else')).toBe('something-else')
  })

  it('read a slash command off the start of a message', () => {
    expect(slashCommandOf('  /Compact now')).toBe('compact')
    expect(slashCommandOf('no command')).toBeUndefined()
    expect(slashCommandOf('/')).toBeUndefined()
  })
})
