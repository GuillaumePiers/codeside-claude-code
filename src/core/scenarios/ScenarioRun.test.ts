import * as fs from 'node:fs'
import * as path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { Scenario, ScenarioCard, ScenarioRunStep, ScenarioStepState } from '../../../webview/src/protocol'
import { keyOf } from '../../../webview/src/scenarios/rules'
import { tempDir } from '../__fixtures__/fakeClaude'
import { RunStore } from './RunStore'
import { ScenarioConversations } from './ScenarioConversations'
import { type StoredRun, abandoned, summarise } from './ScenarioRun'

const hour = 3_600_000
const card = (id: string, title: string): ScenarioCard => ({ id, title, prompt: '', slots: [], dod: '', after: '', model: '', effort: '', permissionMode: '' })
const scenario = (): Scenario => ({
  version: 1,
  id: 's1',
  name: 'Round',
  createdAt: 0,
  updatedAt: 0,
  inputs: [],
  head: { briefing: '', model: '', effort: '', permissionMode: 'default', onQuestion: 'head', retries: 2 },
  scope: 'project',
  stages: [
    { id: 'read', title: 'Read', repeat: 1, untilDone: false, cards: [card('c1', 'Collect the diff')] },
    { id: 'round', title: 'Review, then fix', repeat: 3, untilDone: true, cards: [card('c2', 'Review it'), card('c3', 'Fix what it found')] },
  ],
})
const step = (over: Partial<ScenarioRunStep> & { key?: string }): ScenarioRunStep => ({
  key: over.key ?? keyOf(over.stageId ?? 'read', over.cardId ?? 'c1', over.pass ?? 1),
  cardId: 'c1',
  stageId: 'read',
  pass: 1,
  title: '',
  state: 'waiting',
  conversationId: '',
  startedAt: 0,
  finishedAt: 0,
  slots: {},
  prompt: '',
  said: '',
  summary: '',
  nudges: [],
  verdict: '',
  verdictReason: '',
  handoff: '',
  failure: '',
  error: '',
  cost: 0,
  tokens: 0,
  ...over,
})
const run = (over: Partial<StoredRun> = {}): StoredRun => ({
  id: 'r1',
  scenarioId: 's1',
  scenarioName: 'Round',
  scope: 'project',
  snapshot: scenario(),
  startedAt: 0,
  finishedAt: 0,
  state: 'running',
  runFrom: '',
  inputs: {},
  total: 0,
  headConversationId: '',
  steps: [],
  notes: [],
  question: null,
  failure: '',
  error: '',
  cost: 0,
  tokens: 0,
  ...over,
})
const s = (cardId: string, stageId: string, title: string, state: ScenarioStepState, pass = 1): ScenarioRunStep =>
  step({ cardId, stageId, title, state, pass, startedAt: state === 'waiting' || state === 'skipped' ? 0 : 1_000 })

describe('a run left going by a window that went away', () => {
  it('ends where it was last written, and so does the card it was on', () => {
    const closed = abandoned(
      run({
        writtenAt: 2 * hour,
        steps: [step({ key: 'a', state: 'done', finishedAt: hour }), step({ key: 'b', state: 'running', startedAt: hour }), step({ key: 'c', state: 'waiting' })],
      }),
      9 * hour,
    )
    expect([closed.state, closed.failure, closed.finishedAt]).toEqual(['failed', 'crashed', 2 * hour])
    expect(closed.steps.map((x) => [x.state, x.finishedAt])).toEqual([['done', hour], ['failed', 2 * hour], ['skipped', 2 * hour]])
  })

  it('closes a stretch it stood still in at the same moment', () => {
    const closed = abandoned(run({ state: 'paused', writtenAt: 3 * hour, rested: 10, restingSince: hour, steps: [step({ key: 'a', state: 'paused', rested: 10 })] }), 9 * hour)
    expect([closed.restingSince, closed.rested, closed.steps[0]?.rested]).toEqual([0, 10 + 2 * hour, 10 + 2 * hour])
  })

  it('ends now without a stamp, never later than now nor before the start', () => {
    expect(abandoned(run({ steps: [step({ key: 'a', state: 'running' })] }), 9 * hour).finishedAt).toBe(9 * hour)
    expect(abandoned(run({ writtenAt: 20 * hour }), 9 * hour).finishedAt).toBe(9 * hour)
    expect(abandoned(run({ startedAt: hour, writtenAt: 5 }), 9 * hour).finishedAt).toBe(hour)
  })
})

describe('what a list draws of a run', () => {
  it('places a run on the card still open, or on the last that began', () => {
    const going = summarise(run({ steps: [s('c1', 'read', 'Collect the diff', 'done'), s('c2', 'round', 'Review it', 'done'), s('c3', 'round', 'Fix what it found', 'running')] }))
    expect([going.stageTitle, going.at, going.done]).toEqual(['Review, then fix', 'Fix what it found', 2])
    const stopped = summarise(run({ state: 'stopped', steps: [s('c1', 'read', 'Collect the diff', 'done'), s('c2', 'round', 'Review it', 'failed'), s('c3', 'round', 'Fix what it found', 'skipped')] }))
    expect(stopped.at).toBe('Review it')
  })

  it('names the question by its words, else by its tool', () => {
    const question = { stepKey: '', title: 'Into the report?', tool: 'AskUserQuestion', detail: '', options: [], askedAt: 0 }
    expect(summarise(run({ question })).asking).toBe('Into the report?')
    expect(summarise(run({ question: { ...question, title: '' } })).asking).toBe('AskUserQuestion')
    expect(summarise(run()).asking).toBe('')
  })

  it('carries the road of a going run, and none for a finished one', () => {
    const summary = summarise(
      run({ steps: [s('c1', 'read', 'Collect the diff', 'done'), s('c2', 'round', 'Review it', 'running'), s('c3', 'round', 'Fix what it found', 'waiting'), s('c2', 'round', 'Review it', 'waiting', 2)] }),
    )
    expect(summary.roadmap?.map((stop) => [stop.stage, stop.state, stop.pass])).toEqual([[1, 'done', 1], [2, 'running', 1], [2, 'waiting', 1], [2, 'waiting', 2]])
    expect(summarise(run({ state: 'done', steps: [s('c1', 'read', 'x', 'done')] })).roadmap).toEqual([])
    expect(summarise(run({ steps: [s('c1', 'read', 'x'.repeat(300), 'running')] })).roadmap?.[0]?.title).toHaveLength(80)
  })

  it('shows a run not yet on a card in its first stage with the whole road ahead', () => {
    const starting = summarise(run({ state: 'starting' }))
    expect(starting.stageTitle).toBe('Read')
    expect(starting.roadmap).toHaveLength(1 + 3 * 2)
    expect(summarise(run({ steps: [s('c1', 'read', 'Collect the diff', 'done'), s('c2', 'round', 'Review it', 'waiting')] })).stageTitle).toBe('Review, then fix')
  })

  it('carries the clock as stamps and the star', () => {
    const summary = summarise(run({ state: 'paused', idle: 5, rested: 700, restingSince: 9_000, starred: true }))
    expect([summary.idle, summary.rested, summary.restingSince, summary.starred]).toEqual([5, 700, 9_000, true])
  })
})

describe('RunStore', () => {
  let root: string
  let store: RunStore
  beforeEach(() => {
    root = tempDir()
    store = new RunStore(root, '/work/project')
  })
  afterEach(() => fs.rmSync(root, { recursive: true, force: true }))

  it('keeps a run in its own folder of this project, the whole record and the row', () => {
    store.keep(run({ state: 'done', startedAt: 1_000, finishedAt: 5_000 }), 5_000)
    expect(store.read('r1')).toMatchObject({ state: 'done', writtenAt: 5_000 })
    expect(store.summaries().map((summary) => summary.id)).toEqual(['r1'])
    expect(path.dirname(store.directory)).toBe(path.join(root, 'scenario-runs'))
    expect(fs.existsSync(path.join(store.directory, 'r1', 'run.json'))).toBe(true)
    expect(new RunStore(root, '/work/other').summaries()).toEqual([])
  })

  it('puts a star on and takes it off without moving the moment the run was last walked', () => {
    store.keep(run({ state: 'done' }), 5_000)
    expect(store.star('r1', true)).toBe(true)
    expect([store.read('r1')?.starred, store.summaries()[0]?.starred, store.read('r1')?.writtenAt]).toEqual([true, true, 5_000])
    expect(store.star('r1', false)).toBe(true)
    expect(store.read('r1')?.starred).toBe(false)
    expect(store.star('gone', true)).toBe(false)
  })

  it('closes the runs left going, except the ones alive here, and deletes on request', () => {
    store.keep(run({ id: 'a', state: 'running' }), 1_000)
    store.keep(run({ id: 'b', state: 'running' }), 1_000)
    store.repairAbandoned(new Set(['b']), 9_000)
    expect(store.read('a')).toMatchObject({ state: 'failed', failure: 'crashed', finishedAt: 1_000 })
    expect(store.read('b')?.state).toBe('running')
    expect(store.delete('a')).toBe(true)
    expect(store.read('a')).toBeUndefined()
    expect(store.delete('../..')).toBe(false)
  })

  it('names every conversation its runs held, oldest run first', () => {
    store.keep(run({ id: 'late', startedAt: 2, headConversationId: 'h2', steps: [step({ conversationId: 'c2' })] }))
    store.keep(run({ id: 'early', startedAt: 1, headConversationId: 'h1', steps: [step({ conversationId: 'c1' }), step({ key: 'x' })] }))
    expect(store.conversations()).toEqual(['h1', 'c1', 'h2', 'c2'])
  })
})

describe('ScenarioConversations', () => {
  let root: string
  beforeEach(() => {
    root = tempDir()
  })
  afterEach(() => fs.rmSync(root, { recursive: true, force: true }))

  it('fills the book from past runs the first time, then keeps it', () => {
    let asked = 0
    const book = new ScenarioConversations(root, '/work/project', () => {
      asked += 1
      return ['h1', 'c1']
    })
    expect([...book.all()]).toEqual(['h1', 'c1'])
    book.note('c2')
    book.note('c2')
    book.release('h1')
    expect([...book.all()]).toEqual(['c1', 'c2'])
    expect(asked).toBe(1)
  })

  it('hides nothing when its book cannot be read', () => {
    const book = new ScenarioConversations(root, '/work/project', () => ['h1'])
    book.note('x')
    const file = fs.readdirSync(path.join(root, 'scenario-conversations'))[0]
    fs.writeFileSync(path.join(root, 'scenario-conversations', file, 'conversations.json'), '{ broken')
    expect(book.all().size).toBe(0)
    book.note('y')
    expect(book.all().size).toBe(0)
  })
})
