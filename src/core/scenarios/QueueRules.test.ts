import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { Scenario, ScenarioQueueState, ScenarioQueued } from '../../../webview/src/protocol'
import * as Q from './QueueRules'
import { QueueStore } from './QueueStore'

const entry = (id: string, afterSuccess = true): ScenarioQueued => ({
  id,
  scenarioId: `s-${id}`,
  scope: 'project',
  scenarioName: `Scenario ${id}`,
  inputs: {},
  afterSuccess,
  addedAt: 0,
  failure: '',
})

const queueOf = (...ids: string[]): ScenarioQueueState => ({ ...Q.emptyQueue(), waiting: ids.map((id) => entry(id)) })
const ahead = (outcome: string, going: Q.QueueGoing[] = []): Q.QueueAhead => ({ outcome, going })
const NOW = 1_000_000

describe('QueueRules.step', () => {
  it('starts the first turn at once and writes the run down before it exists', () => {
    const move = Q.step(queueOf('a', 'b'), ahead(Q.OUTCOME_NONE), 'run1', NOW)
    expect(move.kind).toBe('start')
    if (move.kind !== 'start') return
    expect(move.entry.id).toBe('a')
    expect(move.queue.waiting.map((e) => e.id)).toEqual(['b'])
    expect(move.queue).toMatchObject({ runId: 'run1', runName: 'Scenario a', raisedAt: NOW })
  })

  it('waits while the run before is going, then lets a clean ending through', () => {
    const queue = { ...queueOf('b'), runId: 'run1', runName: 'Scenario a', raisedAt: NOW }
    expect(Q.step(queue, ahead(Q.OUTCOME_GOING), 'run2', NOW).kind).toBe('wait')
    expect(Q.step(queue, ahead(Q.OUTCOME_DONE), 'run2', NOW).kind).toBe('start')
  })

  it('stops on a failure or a stop when the next turn wants a clean ending, and stays stopped', () => {
    const queue = { ...queueOf('b'), runId: 'run1', runName: 'Scenario a', raisedAt: NOW }
    for (const outcome of ['failed', 'stopped']) {
      const move = Q.step(queue, ahead(outcome), 'run2', NOW)
      expect(move.kind).toBe('hold')
      if (move.kind !== 'hold') continue
      expect(move.queue).toMatchObject({ held: true, heldWhy: outcome, heldName: 'Scenario a' })
      expect(Q.step(move.queue, ahead(outcome), 'run3', NOW).kind).toBe('wait')
    }
  })

  it('starts a turn that waits for any ending after a failure', () => {
    const queue = { ...Q.emptyQueue(), waiting: [entry('b', false)], runId: 'run1', raisedAt: NOW }
    expect(Q.step(queue, ahead('failed'), 'run2', NOW).kind).toBe('start')
  })

  it('going on anyway forgets the run it stopped on, so the next turn starts', () => {
    const held = { ...queueOf('b'), runId: 'run1', held: true, heldWhy: 'failed', heldName: 'Scenario a' }
    const freed = Q.letGo(held)
    expect(freed).toMatchObject({ held: false, runId: '' })
    expect(Q.step(freed, ahead(Q.OUTCOME_NONE), 'run2', NOW).kind).toBe('start')
  })

  it('lifts the stop when the run it stopped on goes again, not for a run beside it', () => {
    const held = { ...queueOf('b'), runId: 'run1', held: true, heldWhy: 'failed', heldName: 'Scenario a' }
    const move = Q.step(held, ahead(Q.OUTCOME_GOING), 'run2', NOW)
    expect(move.kind).toBe('follow')
    if (move.kind === 'follow') expect(move.queue.held).toBe(false)
    expect(Q.step(held, ahead('failed', [{ id: 'x', name: 'X', startedAt: 1 }]), 'run2', NOW).kind).toBe('wait')
  })

  it('stands behind the newest run started by hand rather than starting beside it', () => {
    const move = Q.step(
      queueOf('a'),
      ahead(Q.OUTCOME_NONE, [
        { id: 'old', name: 'Old', startedAt: 1 },
        { id: 'new', name: 'New', startedAt: 2 },
      ]),
      'run1',
      NOW,
    )
    expect(move.kind).toBe('follow')
    if (move.kind === 'follow') expect(move.queue).toMatchObject({ runId: 'new', runName: 'New', waiting: [{ id: 'a' }] })
  })

  it('stops before standing behind anything else', () => {
    const queue = { ...queueOf('b'), runId: 'run1', raisedAt: NOW }
    expect(Q.step(queue, ahead('failed', [{ id: 'x', name: 'X', startedAt: 1 }]), 'run2', NOW).kind).toBe('hold')
  })

  it('follows nothing while nothing is waiting', () => {
    expect(Q.step(Q.emptyQueue(), ahead(Q.OUTCOME_NONE, [{ id: 'x', name: 'X', startedAt: 1 }]), 'run1', NOW).kind).toBe('wait')
  })

  it('waits for a run raised a moment ago, and stops once it never appeared', () => {
    const queue = { ...queueOf('b'), runId: 'run1', runName: 'Scenario a', raisedAt: NOW }
    expect(Q.step(queue, ahead(Q.OUTCOME_UNKNOWN), 'run2', NOW + 1_000).kind).toBe('wait')
    const move = Q.step(queue, ahead(Q.OUTCOME_UNKNOWN), 'run2', NOW + Q.SETTLING_MS)
    expect(move.kind).toBe('hold')
    if (move.kind === 'hold') expect(move.queue.heldWhy).toBe(Q.OUTCOME_UNKNOWN)
  })
})

describe('QueueRules edits', () => {
  it('a turn put over a run already over starts the queue afresh; over a going one keeps it', () => {
    const over = { ...Q.emptyQueue(), runId: 'run1', runName: 'A', raisedAt: NOW, held: true, heldWhy: 'stopped' }
    const afresh = Q.put(over, entry('b'), 'stopped', NOW + Q.SETTLING_MS)
    expect(afresh).toMatchObject({ runId: '', held: false, waiting: [{ id: 'b' }] })
    const going = { ...Q.emptyQueue(), runId: 'run1', raisedAt: NOW }
    expect(Q.put(going, entry('b'), Q.OUTCOME_GOING, NOW).runId).toBe('run1')
    expect(Q.put(going, entry('b'), Q.OUTCOME_UNKNOWN, NOW + 1).runId).toBe('run1')
  })

  it('a turn put on a stopped queue with turns waiting keeps the stop', () => {
    const held = { ...queueOf('a'), runId: 'run1', held: true, heldWhy: 'failed' }
    expect(Q.put(held, entry('b'), 'failed', NOW + Q.SETTLING_MS)).toMatchObject({ held: true, waiting: [{ id: 'a' }, { id: 'b' }] })
  })

  it('the last turn taken off lets go of the stop', () => {
    const held = { ...queueOf('a'), held: true, heldWhy: 'failed' }
    expect(Q.remove(held, 'a')).toMatchObject({ waiting: [], held: false })
    expect(Q.remove(held, 'nope')).toBe(held)
  })

  it('an entry that would not start goes back to the head, once, and stops the queue', () => {
    const queue = { ...queueOf('b'), runId: 'run1', raisedAt: NOW }
    const back = Q.refused(queue, entry('a'), 'scenarioGone')
    expect(back.waiting.map((e) => e.id)).toEqual(['a', 'b'])
    expect(back.waiting[0].failure).toBe('scenarioGone')
    expect(back).toMatchObject({ runId: '', held: true, heldWhy: 'scenarioGone', heldName: 'Scenario a' })
    expect(Q.refused(back, back.waiting[0], 'again').waiting.map((e) => e.id)).toEqual(['a', 'b'])
    expect(Q.step(back, ahead(Q.OUTCOME_GOING), 'run2', NOW).kind).toBe('follow')
    expect(Q.letGo(back).waiting[0].failure).toBe('')
  })

  it('moves a turn one step at a time and not off the end', () => {
    const queue = queueOf('a', 'b', 'c')
    expect(Q.move(queue, 'c', -1).waiting.map((e) => e.id)).toEqual(['a', 'c', 'b'])
    expect(Q.move(queue, 'a', -1)).toBe(queue)
    expect(Q.move(queue, 'c', 1)).toBe(queue)
    expect(Q.mode(queue, 'b', false).waiting[1].afterSuccess).toBe(false)
  })

  it('emptying the queue lets go of the stop and keeps the run it stood behind', () => {
    expect(Q.clear({ ...queueOf('a'), runId: 'run1', held: true, heldWhy: 'failed' })).toMatchObject({ waiting: [], held: false, runId: 'run1' })
  })

  it('drops the turns of deleted scenarios, never on an unreadable shelf, and follows a move of shelf', () => {
    const queue = queueOf('a', 'b')
    const moved = { id: 's-a', scope: 'user' } as Scenario
    expect(Q.keepOnly(queue, [], undefined)).toBe(queue)
    const kept = Q.keepOnly(queue, [], [moved])
    expect(kept.waiting).toEqual([{ ...entry('a'), scope: 'user' }])
  })

  it('reads a queue off the disk with its defaults, an old page missing afterSuccess reading as true', () => {
    expect(Q.readQueue({ waiting: [{ id: 'x', scenarioId: 's' }] })?.waiting[0]).toMatchObject({ afterSuccess: true, scope: 'project', inputs: {} })
    expect(Q.readQueue([])).toBeUndefined()
  })
})

describe('QueueStore', () => {
  const roots: string[] = []
  const make = (): QueueStore => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codeside-queue-'))
    roots.push(root)
    return new QueueStore(root, '/some/project')
  }
  afterEach(() => {
    for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true })
  })

  it('a missing file is an empty queue; an unreadable one is never written over', () => {
    const store = make()
    expect(store.stored()).toEqual(Q.emptyQueue())
    expect(store.edit((q) => Q.put(q, entry('a'), Q.OUTCOME_NONE, NOW))).toBe(true)
    expect(store.stored()?.waiting.map((e) => e.id)).toEqual(['a'])
    fs.writeFileSync(store.file, '{ broken')
    expect(store.stored()).toBeUndefined()
    expect(store.edit((q) => Q.clear(q))).toBe(false)
    expect(store.claimNext(() => ahead(Q.OUTCOME_NONE), 'run1', NOW)).toEqual({ kind: 'wait' })
    expect(fs.readFileSync(store.file, 'utf8')).toBe('{ broken')
  })

  it('takes a turn in the file, and puts a refused one back', () => {
    const store = make()
    store.edit((q) => Q.put(Q.put(q, entry('a'), Q.OUTCOME_NONE, NOW), entry('b'), Q.OUTCOME_NONE, NOW))
    const move = store.claimNext(() => ahead(Q.OUTCOME_NONE), 'run1', NOW)
    expect(move.kind).toBe('start')
    expect(store.stored()).toMatchObject({ runId: 'run1', waiting: [{ id: 'b' }] })
    if (move.kind === 'start') store.putBack(move.entry, 'noClaude')
    expect(store.stored()).toMatchObject({ held: true, heldWhy: 'noClaude', waiting: [{ id: 'a', failure: 'noClaude' }, { id: 'b' }] })
  })

  it('goes ahead past a hold left by a window that went away', () => {
    const store = make()
    store.edit((q) => q)
    const lock = `${store.file}.lock`
    fs.mkdirSync(path.dirname(lock), { recursive: true })
    fs.writeFileSync(lock, '')
    const old = new Date(Date.now() - 60_000)
    fs.utimesSync(lock, old, old)
    expect(store.edit((q) => Q.put(q, entry('a'), Q.OUTCOME_NONE, NOW))).toBe(true)
    expect(fs.existsSync(lock)).toBe(false)
  })
})
