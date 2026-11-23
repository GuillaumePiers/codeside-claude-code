import * as fs from 'node:fs'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { Scenario, ScenarioCard, ScenarioStage } from '../../../webview/src/protocol'
import { fakeClaude, tempDir, waitFor } from '../__fixtures__/fakeClaude'
import { judgeCommand } from './HeadFence'
import { readReply } from './HeadTalk'
import { ScenarioEngine, carryOnPoint } from './ScenarioEngine'
import type { StoredRun } from './ScenarioRun'

const card = (id: string, prompt: string, over: Partial<ScenarioCard> = {}): ScenarioCard => ({
  id,
  title: `Card ${id}`,
  prompt,
  slots: [],
  dod: '',
  after: '',
  model: '',
  effort: '',
  permissionMode: '',
  ...over,
})
const stage = (id: string, cards: ScenarioCard[], over: Partial<ScenarioStage> = {}): ScenarioStage => ({ id, title: `Stage ${id}`, repeat: 1, untilDone: false, cards, ...over })
const scenario = (stages: ScenarioStage[], head: Partial<Scenario['head']> = {}): Scenario => ({
  version: 1,
  id: 's1',
  name: 'Round',
  createdAt: 0,
  updatedAt: 0,
  scope: 'project',
  inputs: [{ id: 'i1', name: 'file', label: 'File', placeholder: '', required: false }],
  head: { briefing: '', model: '', effort: '', permissionMode: 'default', onQuestion: 'head', retries: 2, onGiveUp: 'stop', ...head },
  stages,
})

describe('ScenarioEngine', () => {
  let cwd: string
  let engine: ScenarioEngine | undefined
  let finished: StoredRun | undefined
  let noted: string[]

  beforeEach(() => {
    cwd = tempDir()
    finished = undefined
    noted = []
  })

  afterEach(() => {
    engine?.abandon()
    engine = undefined
    fs.rmSync(cwd, { recursive: true, force: true })
  })

  const start = (s: Scenario, timings: { tickMs?: number; headCeilingMs?: number } = {}): ScenarioEngine => {
    engine = new ScenarioEngine({
      launch: { executable: fakeClaude(), cwd, env: {}, appendPrompt: true, defaultModel: '', defaultEffort: '' },
      run: {
        id: 'r1', scenarioId: s.id, scenarioName: s.name, scope: 'project', snapshot: s, startedAt: Date.now(), finishedAt: 0, state: 'starting', runFrom: '',
        inputs: { file: 'a.ts' }, total: 0, headConversationId: '', steps: [], notes: [], question: null, failure: '', error: '', cost: 0, tokens: 0,
      },
      onChange: () => {},
      onFinished: (run) => {
        finished = run
      },
      noteConversation: (id) => noted.push(id),
      ...timings,
    })
    engine.begin()
    return engine
  }
  const end = (): Promise<StoredRun> => waitFor(() => finished, 15_000)

  it('walks the cards: the head fills the slots, each card works in its own session, the head judges it', async () => {
    start(scenario([stage('a', [card('c1', 'read {{file}} for [[topic]]', { slots: [{ id: 'x', name: 'topic', description: 'what to look for' }] }), card('c2', 'write it down')])]))
    const run = await end()
    expect(run.state).toBe('done')
    expect(run.steps.map((s) => [s.state, s.verdict, s.handoff])).toEqual([['done', 'done', 'the result'], ['done', 'done', 'the result']])
    expect(run.steps[0]).toMatchObject({ prompt: 'read a.ts for value of topic', slots: { topic: 'value of topic' }, summary: 'did: read a.ts for value of topic' })
    expect(run.notes.map((n) => n.text)).toEqual(['Ready.', 'Filled.', 'Done.', 'Filled.', 'Done.'])
    expect(run.cost).toBeGreaterThan(0)
    expect(run.tokens).toBeGreaterThan(0)
    expect(run.headConversationId).toMatch(/^head-/)
    expect(noted).toHaveLength(3)
    expect(run.steps.every((s) => s.conversationId.startsWith('card-'))).toBe(true)
  })

  it('sends a card back to work once, in the same session', async () => {
    start(scenario([stage('a', [card('c1', 'please retry this')])]))
    const run = await end()
    expect(run.state).toBe('done')
    expect(run.steps[0]).toMatchObject({ nudges: ['do the rest'], summary: 'did the rest' })
  })

  it('stops the run on a card the head says is not done', async () => {
    start(scenario([stage('a', [card('c1', 'CANNOT do it'), card('c2', 'never reached')])]))
    const run = await end()
    expect(run).toMatchObject({ state: 'failed', failure: 'undone' })
    expect(run.steps.map((s) => s.state)).toEqual(['failed', 'skipped'])
  })

  it("has the head decide a card's question, the answer as the tool takes it", async () => {
    start(scenario([stage('a', [card('c1', 'ASK-ME something')])]))
    const run = await end()
    expect(run.state).toBe('done')
    expect(run.steps[0]?.summary).toBe('answered: {"Which colour?":"Red"}')
    expect(run.notes.map((n) => n.text)).toContain('Red it is.')
  })

  it('stands on a question for the person when the scenario says so, and goes on with their answer', async () => {
    const going = start(scenario([stage('a', [card('c1', 'ASK-ME something')])], { onQuestion: 'stop' }))
    await waitFor(() => (going.run.state === 'blocked' ? true : undefined), 10_000)
    expect(going.run.question).toMatchObject({ title: 'Which colour?', tool: 'AskUserQuestion', options: ['Red', 'Blue'] })
    expect(going.run.restingSince).toBeGreaterThan(0)
    going.answer(true, 'Blue')
    const run = await end()
    expect(run.state).toBe('done')
    expect(run.steps[0]?.summary).toBe('answered: {"Which colour?":"Blue"}')
    expect(run.question).toBeNull()
    expect(run.restingSince).toBe(0)
  })

  it('refuses a command the head would let a card run, when it goes past the briefing', async () => {
    start(scenario([stage('a', [card('c1', 'RUN-CMD now')])]))
    const run = await end()
    expect(run.steps[0]?.summary).toBe('bash: deny')
  })

  it('asks the head whether a stage that runs while worth running goes round again', async () => {
    start(scenario([stage('a', [card('c1', 'look')], { repeat: 3, untilDone: true }), stage('b', [card('c2', 'then this')])]))
    const run = await end()
    expect(run.state).toBe('done')
    expect(run.steps.map((s) => [s.stageId, s.pass, s.state])).toEqual([['a', 1, 'done'], ['a', 2, 'skipped'], ['a', 3, 'skipped'], ['b', 1, 'done']])
  })

  it('fences the head: no write, read-only commands only', async () => {
    start(scenario([stage('a', [card('c1', 'look')])], { briefing: 'TRY-WRITE' }))
    const run = await end()
    expect(run.notes[0]?.text).toBe('fence: deny,allow')
  })

  it('ends a run whose head twice answers without an object', async () => {
    start(scenario([stage('a', [card('c1', 'look')])], { briefing: 'NO-OBJECT' }))
    expect(await end()).toMatchObject({ state: 'failed', failure: 'noVerdict' })
  })

  it('ends a run whose head stops answering', async () => {
    start(scenario([stage('a', [card('c1', 'look')])], { briefing: 'SILENT-HEAD' }), { tickMs: 50, headCeilingMs: 300 })
    expect(await end()).toMatchObject({ state: 'failed', failure: 'headSilent' })
  })

  it('stops when asked, the card it was on cut short', async () => {
    const going = start(scenario([stage('a', [card('c1', 'HANG here')])]))
    await waitFor(() => (going.run.steps[0]?.state === 'running' ? true : undefined), 10_000)
    going.stop()
    const run = await end()
    expect(run).toMatchObject({ state: 'stopped', failure: 'stopped' })
    expect(run.steps[0]).toMatchObject({ state: 'failed', failure: 'stopped' })
  })

  it('pauses a card at work and carries it on at resume, the paused time not counted as work', async () => {
    const going = start(scenario([stage('a', [card('c1', 'HANG here')])]))
    await waitFor(() => (going.run.steps[0]?.state === 'running' ? true : undefined), 10_000)
    going.pause()
    expect(going.run.state).toBe('paused')
    expect(going.run.steps[0]?.state).toBe('paused')
    expect(going.run.restingSince).toBeGreaterThan(0)
    await new Promise((resolve) => setTimeout(resolve, 30))
    going.resume()
    const run = await end()
    expect(run.state).toBe('done')
    expect(run.steps[0]?.summary).toMatch(/^did: Carry on from where you stopped\./)
    expect(run.rested).toBeGreaterThan(0)
  })

  it('carries a card on only once the turn its pause cut short has closed', async () => {
    const going = start(scenario([stage('a', [card('c1', 'HANG here, SLOW-RESUME')])]))
    await waitFor(() => (going.run.steps[0]?.state === 'running' ? true : undefined), 10_000)
    going.pause()
    await new Promise((resolve) => setTimeout(resolve, 30))
    going.resume()
    const run = await end()
    expect(run.state).toBe('done')
    expect(run.steps[0]?.summary).toMatch(/^did: Carry on from where you stopped\./)
  })

  it('puts the question to the head again when it was paused waiting on its answer', async () => {
    const going = start(scenario([stage('a', [card('c1', 'look')])], { briefing: 'SLOW-HEAD' }))
    await waitFor(() => (going.run.headConversationId ? true : undefined), 10_000)
    going.pause()
    going.resume()
    expect((await end()).state).toBe('done')
  })

  it('takes an answer to the question it stands on while paused, and goes back to work at resume', async () => {
    const going = start(scenario([stage('a', [card('c1', 'ASK-ME something')])], { onQuestion: 'stop' }))
    await waitFor(() => (going.run.state === 'blocked' ? true : undefined), 10_000)
    going.pause()
    going.answer(true, 'Blue')
    expect(going.run.question).toBeNull()
    going.resume()
    const run = await end()
    // The answer may reach the card before or after the resume's own word: either way it is in what was judged.
    expect(run.steps[0]?.summary).toContain('answered: {"Which colour?":"Blue"}')
  })

  it('picks up a run that fell over on the card it stood on, over its conversation, with the reason it failed', async () => {
    start(scenario([stage('a', [card('c1', 'look'), card('c2', 'CANNOT do it'), card('c3', 'then this')])]))
    const failed = await end()
    expect(failed.state).toBe('failed')
    expect(carryOnPoint(failed)).toEqual({ at: 1, begun: true })
    const first = failed.steps[1].conversationId

    finished = undefined
    engine = new ScenarioEngine({
      launch: { executable: fakeClaude(), cwd, env: {}, appendPrompt: true, defaultModel: '', defaultEffort: '' },
      run: failed,
      onChange: () => {},
      onFinished: (run) => {
        finished = run
      },
      noteConversation: (id) => noted.push(id),
    })
    engine.carryOn()
    expect(engine.run.state).toBe('running')
    const run = await end()
    expect(run.state).toBe('done')
    expect(run.steps.map((s) => s.state)).toEqual(['done', 'done', 'done'])
    expect(run.steps[1]?.summary).toContain('The main thread judged it not done yet: it could not')
    expect(first).toBeTruthy()
  })

  it('cannot pick up a run that finished, or whose head never came up', () => {
    const base = { state: 'failed', headConversationId: 'h', steps: [{ state: 'done' }, { state: 'skipped' }] } as unknown as StoredRun
    expect(carryOnPoint(base)).toEqual({ at: 1, begun: false })
    expect(carryOnPoint({ ...base, state: 'done' })).toBeUndefined()
    expect(carryOnPoint({ ...base, headConversationId: '' })).toBeUndefined()
    expect(carryOnPoint({ ...base, steps: [{ state: 'done' }] } as unknown as StoredRun)).toBeUndefined()
  })

  it('runs a stage once per item of the list the head gives, the item written into each pass', async () => {
    start(scenario([stage('a', [card('c1', 'review [[file]] closely')], { each: { name: 'file', description: 'the files to review' } }), stage('b', [card('c2', 'sum up')])]))
    const run = await end()
    expect(run.state).toBe('done')
    expect(run.steps.map((s) => [s.stageId, s.pass, s.item?.label ?? '', s.state])).toEqual([
      ['a', 1, 'First file', 'done'],
      ['a', 2, 'Second file', 'done'],
      ['b', 1, '', 'done'],
    ])
    expect(run.steps[1]?.prompt).toBe('review b.ts closely')
    expect(run.total).toBe(3)
  })

  it('skips a stage whose list is empty, and ends a run whose list is too long', async () => {
    start(scenario([stage('a', [card('c1', 'EMPTY-LIST [[file]]')], { each: { name: 'file', description: 'none' } }), stage('b', [card('c2', 'sum up')])]))
    const run = await end()
    expect(run.state).toBe('done')
    expect(run.steps.map((s) => [s.stageId, s.state])).toEqual([['a', 'skipped'], ['b', 'done']])

    finished = undefined
    start(scenario([stage('a', [card('c1', 'LONG-LIST [[file]]')], { each: { name: 'file', description: 'many' } })]))
    expect(await end()).toMatchObject({ state: 'failed', failure: 'longList' })
  })

  it('gives an item put off a second go after the rest of the list', async () => {
    start(scenario([stage('a', [card('c1', 'LATER-ONCE [[file]]')], { each: { name: 'file', description: 'files' } })]))
    const run = await end()
    expect(run.state).toBe('done')
    expect(run.steps.map((s) => [s.pass, s.item?.label, s.verdict, s.item?.again ?? ''])).toEqual([
      [1, 'First file', 'later', ''],
      [2, 'Second file', 'done', ''],
      [3, 'First file', 'done', 'the service was down'],
    ])
  })

  it('hands a card its session could not finish to the head, which finishes it itself', async () => {
    start(scenario([stage('a', [card('c1', 'CANNOT do it'), card('c2', 'then this')])], { onGiveUp: 'head' }))
    const run = await end()
    expect(run.state).toBe('done')
    expect(run.steps[0]).toMatchObject({ state: 'done', takeOver: 'it could not', handoff: 'finished by the head' })
    expect(run.notes.map((n) => n.text)).toContain('I finished it myself.')
  })

  it('waits for the helpers a card started before judging it', async () => {
    start(scenario([stage('a', [card('c1', 'HELPERS please')])]), { tickMs: 50 })
    const run = await end()
    expect(run.state).toBe('done')
    expect(run.steps[0]?.summary).toBe('started a helper\n\nthe helper reported: all fine')
  })

  it('takes the person\'s words to the head, and passes on what is for the card', async () => {
    const going = start(scenario([stage('a', [card('c1', 'HANG here')])]))
    await waitFor(() => (going.run.steps[0]?.state === 'running' ? true : undefined), 10_000)
    expect(going.tell('tell the card PASS-ON to hurry')).toBe(true)
    await waitFor(() => (going.run.notes.some((n) => n.relayed) ? true : undefined), 10_000)
    const notes = going.run.notes
    expect(notes.find((n) => n.who === 'person')).toMatchObject({ text: 'tell the card PASS-ON to hurry', deliveredAt: expect.any(Number) as number })
    expect(notes.find((n) => n.relayed)).toMatchObject({ text: 'Passing it on.', relayed: 'hurry up' })
    const run = await end()
    expect(run.steps[0]?.summary).toBe('relayed: hurry up')
  })

  it('rests on a limit and carries on by itself at its reset', async () => {
    const going = start(scenario([stage('a', [card('c1', 'LIMIT-ONCE work')])]))
    await waitFor(() => (going.run.limit ? true : undefined), 10_000)
    expect(going.run.state).toBe('paused')
    expect(going.run.notes.at(-1)).toMatchObject({ who: 'panel', move: { reason: 'limit', waits: true } })
    expect(going.run.notes.at(-1)?.text).toMatch(/^The 5-hour limit of .* ran out\. The run waits and goes on by itself at \d\d:\d\d\.$/)
    // The person does not wait for the reset: resume tries now.
    going.resume()
    const run = await end()
    expect(run.state).toBe('done')
    expect(run.limit).toBeUndefined()
  })

  it('follows the account the person chooses, raising its processes again over their conversations', async () => {
    const env = (account: string) => ({ FAKE_ACCOUNT: account })
    engine = new ScenarioEngine({
      launch: { executable: fakeClaude(), cwd, env: env('a'), appendPrompt: true, defaultModel: '', defaultEffort: '' },
      run: {
        id: 'r1', scenarioId: 's1', scenarioName: 'Round', scope: 'project', snapshot: scenario([stage('a', [card('c1', 'SLOW-CARD here')])]), startedAt: Date.now(), finishedAt: 0, state: 'starting', runFrom: '',
        inputs: {}, total: 0, headConversationId: '', steps: [], notes: [], question: null, failure: '', error: '', cost: 0, tokens: 0,
      },
      account: 'a',
      environment: env,
      labelOf: (account) => `account ${account}`,
      onChange: () => {},
      onFinished: (run) => {
        finished = run
      },
      noteConversation: () => {},
    })
    const going = engine
    going.begin()
    await waitFor(() => (going.run.steps[0]?.state === 'running' ? true : undefined), 10_000)
    going.follow('b')
    expect(going.run.notes.at(-1)).toMatchObject({ who: 'panel', text: 'Moved the run to account b - the account you chose.' })
    const run = await end()
    expect(run.state).toBe('done')
    // The card came up again on the chosen account, its work started over (no transcript to carry on).
    expect(run.steps[0]?.summary).toBe('did: SLOW-CARD here [b]')
  })

})

describe('what the head says', () => {
  it('reads the last object out of its words, fences and strings respected', () => {
    expect(readReply('Done.\n\n```json\n{"done": true, "reason": "a } in a string"}\n```')).toEqual({ words: 'Done.', body: { done: true, reason: 'a } in a string' } })
    expect(readReply('no object here')).toEqual({ words: 'no object here' })
    expect(readReply('{"a": 1} then {"b": 2}').body).toEqual({ b: 2 })
  })

  it('lets the head read and refuses what writes', () => {
    expect(judgeCommand('git status && ls -la').ok).toBe(true)
    expect(judgeCommand('git -C sub log').ok).toBe(true)
    for (const bad of ['git commit -m x', 'rm -rf build', 'echo x > file', 'sed -i s/a/b/ f', 'npm install', 'curl -o x http://y', 'node', 'python -m pip install x', "awk 'BEGIN{system(\"ls\")}'"]) {
      expect(judgeCommand(bad).ok, bad).toBe(false)
    }
  })
})
