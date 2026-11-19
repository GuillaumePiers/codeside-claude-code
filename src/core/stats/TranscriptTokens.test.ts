import * as fs from 'node:fs'
import * as path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { tempDir } from '../__fixtures__/fakeClaude'
import { StatsLedger } from './StatsLedger'
import { TranscriptTokens, hashOf, millions, projectKeyOf, projectOf } from './TranscriptTokens'

const HOUR = 3_600_000
const NOW = Date.parse('2026-10-16T12:00:00Z')

describe('TranscriptTokens', () => {
  let dir: string
  let root: string
  let clock: number
  let ledger: StatsLedger
  let tokens: TranscriptTokens

  beforeEach(() => {
    dir = tempDir()
    root = path.join(dir, 'projects')
    fs.mkdirSync(root)
    clock = NOW
    ledger = new StatsLedger(undefined, () => {}, () => clock)
    tokens = new TranscriptTokens(ledger, () => root, () => clock)
  })

  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }))

  const answer = (at: string, id: string, total = 100, cwd?: string): string =>
    JSON.stringify({
      type: 'assistant',
      ...(cwd ? { cwd } : {}),
      timestamp: at,
      requestId: `req-${id}`,
      message: {
        id,
        usage: { input_tokens: total / 4, output_tokens: total / 4, cache_read_input_tokens: total / 4, cache_creation_input_tokens: total / 4 },
      },
    })

  const transcript = (file: string, changed: number, ...lines: string[]): string => {
    const full = path.join(root, file)
    fs.mkdirSync(path.dirname(full), { recursive: true })
    fs.writeFileSync(full, lines.join('\n') + '\n')
    fs.utimesSync(full, changed / 1000, changed / 1000)
    return full
  }

  const home = (): { hours: Map<number, number>; readAt: number } =>
    ledger.read((snapshot) => snapshot.tokens.get(`h-${hashOf(path.resolve(root))}`)!)
  const hourOf = (at: string): number => Math.floor(Date.parse(at) / HOUR)

  it('reads every transcript the first time and counts all four kinds once', async () => {
    transcript('-work-app/a.jsonl', NOW - 40 * 24 * HOUR, answer('2026-09-06T08:10:00Z', 'm1'), '{"type":"user","message":{"content":"no usage"}}')
    transcript(
      '-work-app/b.jsonl',
      NOW,
      answer('2026-10-16T09:05:00Z', 'm2', 400),
      answer('2026-10-16T09:50:00Z', 'm3', 200),
      answer('2026-10-16T09:05:00Z', 'm2', 400),
    )
    transcript('-work-app/b/subagents/agent-1.jsonl', NOW, answer('2026-10-16T11:30:00Z', 'm4', 40))

    expect(await tokens.refresh()).toBe(640)
    expect(home().hours.get(hourOf('2026-09-06T08:00:00Z'))).toBe(100)
    expect(home().hours.get(hourOf('2026-10-16T09:00:00Z'))).toBe(600)
    expect(home().hours.get(hourOf('2026-10-16T11:00:00Z'))).toBe(40)
    expect(home().readAt).toBe(NOW)
  })

  it('counts a streamed answer once, at its whole cost, in the hour it began', async () => {
    transcript(
      '-work-app/a.jsonl',
      NOW,
      answer('2026-10-16T09:58:00Z', 'm1', 100),
      answer('2026-10-16T09:59:00Z', 'm1', 160),
      answer('2026-10-16T10:01:00Z', 'm1', 240),
    )
    await tokens.refresh()
    expect(home().hours.get(hourOf('2026-10-16T09:00:00Z'))).toBe(240)
    expect(home().hours.has(hourOf('2026-10-16T10:00:00Z'))).toBe(false)
  })

  it('opens only what changed since the last reading, and never counts an old hour down', async () => {
    const old = transcript('-work-app/old.jsonl', NOW - 10 * 24 * HOUR, answer('2026-10-06T10:00:00Z', 'm1'), answer('2026-10-06T10:20:00Z', 'm9'))
    await tokens.refresh()

    fs.writeFileSync(old, answer('2026-10-06T10:00:00Z', 'm1', 900) + '\n')
    fs.utimesSync(old, (NOW - 10 * 24 * HOUR) / 1000, (NOW - 10 * 24 * HOUR) / 1000)
    clock = NOW + HOUR
    transcript('-work-app/new.jsonl', NOW + HOUR, answer('2026-10-16T12:30:00Z', 'm2', 80))
    transcript('-work-app/resumed.jsonl', NOW + HOUR, answer('2026-10-06T10:00:00Z', 'm1'))

    expect(await tokens.refresh()).toBe(80)
    expect(home().hours.get(hourOf('2026-10-06T10:00:00Z'))).toBe(200)
    expect(home().readAt).toBe(NOW + HOUR)
  })

  it('answers for today from the book when there is no folder', async () => {
    fs.rmSync(root, { recursive: true })
    expect(await tokens.refresh()).toBe(0)
    tokens.readIfNever()
    expect(tokens.isReading()).toBe(false)
  })

  it('says it is reading while a first reading goes on, and reads only once', async () => {
    transcript('-x/a.jsonl', NOW, answer('2026-10-16T09:05:00Z', 'm1'))
    tokens.readIfNever()
    expect(tokens.isReading()).toBe(true)
    await tokens.refresh()
    expect(tokens.isReading()).toBe(false)
    tokens.readIfNever()
    expect(tokens.isReading()).toBe(false)
  })

  it('puts the tokens down to the project a directory lies in', async () => {
    const work = path.join(dir, 'work')
    const app = path.join(work, 'app')
    const repo = path.join(work, 'repo')
    fs.mkdirSync(path.join(app, 'webview'), { recursive: true })
    fs.mkdirSync(path.join(repo, '.git'), { recursive: true })
    fs.mkdirSync(path.join(repo, 'sub'), { recursive: true })
    ledger.update((snapshot) => snapshot.project(projectKeyOf(app), 'app'))

    transcript(
      '-a/a.jsonl',
      NOW,
      answer('2026-10-16T09:00:00Z', 'm1', 100, path.join(app, 'webview')),
      answer('2026-10-16T09:10:00Z', 'm2', 40, path.join(repo, 'sub')),
      answer('2026-10-16T09:20:00Z', 'm3', 8, path.join(work, 'loose')),
    )
    await tokens.refresh()
    const projects = ledger.read((snapshot) => snapshot.tokensByProject())
    expect(projects.get(projectKeyOf(app))).toEqual({ name: 'app', days: new Map([['2026-10-16', 100]]) })
    expect(projects.get(projectKeyOf(repo))).toEqual({ name: 'repo', days: new Map([['2026-10-16', 40]]) })
    expect(projects.get(projectKeyOf(path.join(work, 'loose')))?.name).toBe('loose')
  })

  it('names no path in its keys', () => {
    expect(projectKeyOf('/home/me/secret')).toMatch(/^p-[A-Za-z0-9_-]{16}$/)
    expect(projectKeyOf('C:\\x\\y')).toBe(projectKeyOf('C:/x/y'))
    expect(projectOf('/nowhere/at/all', new Map()).name).toBe('all')
    expect(millions(445_512_000)).toBe('445.5M')
  })
})
