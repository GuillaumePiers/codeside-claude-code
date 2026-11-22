import type { Scenario, ScenarioQueueState, ScenarioQueued, ScenarioScope } from '../../../webview/src/protocol'

/**
 * The arithmetic of a project's scenario queue, away from the file and the processes. Ported from QueueRules.kt.
 *
 * Everything on the queue starts one at a time, in order, and nothing starts while the run before it - its own,
 * or one started by hand - is still going. A turn that wants a clean ending and does not get one stops the
 * queue until a person says to go on or to drop what is left.
 */

/** How long a run the queue raised may be missing from the disk before its absence counts as an ending. */
export const SETTLING_MS = 60_000

/** How the run the queue stands behind turned out; any finished state other than `done` is a failure. */
export const OUTCOME_NONE = 'none'
export const OUTCOME_DONE = 'done'
export const OUTCOME_GOING = 'going'
export const OUTCOME_UNKNOWN = 'unknown'

export interface QueueGoing {
  id: string
  name: string
  startedAt: number
}

/** What lies ahead: how the named run stands, and every other run of this project going now. */
export interface QueueAhead {
  outcome: string
  going: QueueGoing[]
}

export type QueueMove =
  | { kind: 'wait' }
  /** Raise this entry; `queue` has the turn taken already and is written before anything starts. */
  | { kind: 'start'; entry: ScenarioQueued; queue: ScenarioQueueState }
  | { kind: 'hold'; queue: ScenarioQueueState }
  /** Stand behind a run the queue did not raise (or one picked up again after a stop): write, raise nothing. */
  | { kind: 'follow'; queue: ScenarioQueueState }

export const emptyQueue = (): ScenarioQueueState => ({
  waiting: [],
  runId: '',
  runName: '',
  raisedAt: 0,
  held: false,
  heldWhy: '',
  heldName: '',
})

const text = (value: unknown): string => (typeof value === 'string' ? value : '')
const scopeOf = (value: unknown): ScenarioScope => (value === 'user' ? 'user' : 'project')

/** A queue as read off the disk, every field given its default; undefined when it is not a queue at all. */
export const readQueue = (raw: unknown): ScenarioQueueState | undefined => {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined
  const value = raw as Record<string, unknown>
  const waiting = Array.isArray(value.waiting) ? value.waiting : []
  return {
    waiting: waiting
      .filter((entry): entry is Record<string, unknown> => !!entry && typeof entry === 'object')
      .map((entry) => ({
        id: text(entry.id),
        scenarioId: text(entry.scenarioId),
        scope: scopeOf(entry.scope),
        scenarioName: text(entry.scenarioName),
        inputs: Object.fromEntries(
          Object.entries(entry.inputs && typeof entry.inputs === 'object' ? (entry.inputs as Record<string, unknown>) : {}).filter(
            (pair): pair is [string, string] => typeof pair[1] === 'string',
          ),
        ),
        afterSuccess: entry.afterSuccess !== false,
        addedAt: typeof entry.addedAt === 'number' ? entry.addedAt : 0,
        failure: text(entry.failure),
      }))
      .filter((entry) => entry.id !== ''),
    runId: text(value.runId),
    runName: text(value.runName),
    raisedAt: typeof value.raisedAt === 'number' ? value.raisedAt : 0,
    held: value.held === true,
    heldWhy: text(value.heldWhy),
    heldName: text(value.heldName),
  }
}

/** Whether the named run is behind the queue: over, never raised, or still missing once it had time to appear. */
const behind = (queue: ScenarioQueueState, outcome: string, now: number): boolean =>
  outcome !== OUTCOME_GOING && !(outcome === OUTCOME_UNKNOWN && now - queue.raisedAt < SETTLING_MS)

/** On the end. A turn put on an empty queue over a run already behind it starts the queue afresh. */
export const put = (queue: ScenarioQueueState, entry: ScenarioQueued, outcome: string, now: number): ScenarioQueueState => {
  const base = queue.waiting.length === 0 && behind(queue, outcome, now) ? letGo(queue) : queue
  return { ...base, waiting: [...base.waiting, entry] }
}

/** One turn off; the last one gone takes the stop with it. */
export const remove = (queue: ScenarioQueueState, id: string): ScenarioQueueState => {
  if (!id.trim()) return queue
  const waiting = queue.waiting.filter((entry) => entry.id !== id)
  if (waiting.length === queue.waiting.length) return queue
  const left = { ...queue, waiting }
  return waiting.length === 0 ? clear(left) : left
}

/** One turn up or down, by identifier; out of range does nothing. */
export const move = (queue: ScenarioQueueState, id: string, by: number): ScenarioQueueState => {
  const at = queue.waiting.findIndex((entry) => entry.id === id)
  const step = Math.trunc(by)
  if (at < 0 || step === 0) return queue
  const to = at + step
  if (to < 0 || to >= queue.waiting.length) return queue
  const waiting = [...queue.waiting]
  const [moved] = waiting.splice(at, 1)
  waiting.splice(to, 0, moved)
  return { ...queue, waiting }
}

export const mode = (queue: ScenarioQueueState, id: string, afterSuccess: boolean): ScenarioQueueState => ({
  ...queue,
  waiting: queue.waiting.map((entry) => (entry.id === id ? { ...entry, afterSuccess } : entry)),
})

/** Empty it; the run it stood behind stays named, the stop goes. */
export const clear = (queue: ScenarioQueueState): ScenarioQueueState => ({ ...queue, waiting: [], held: false, heldWhy: '', heldName: '' })

/**
 * Go on anyway. The run it stood behind is forgotten with the stop: kept, the next step would read the same
 * failure and stop again. The head's mark of a failed start goes too.
 */
export const letGo = (queue: ScenarioQueueState): ScenarioQueueState => ({
  ...queue,
  held: false,
  heldWhy: '',
  heldName: '',
  runId: '',
  runName: '',
  raisedAt: 0,
  waiting: queue.waiting.map((entry, at) => (at === 0 ? { ...entry, failure: '' } : entry)),
})

/** What the queue does now. `runId` is the name the next run will be given, written before it exists. */
export const step = (queue: ScenarioQueueState, ahead: QueueAhead, runId: string, now: number): QueueMove => {
  // A stop is about an ending; the run it stopped on going again takes the ending back.
  if (queue.held) {
    if (ahead.outcome !== OUTCOME_GOING) return { kind: 'wait' }
    return { kind: 'follow', queue: { ...queue, held: false, heldWhy: '', heldName: '' } }
  }
  if (!behind(queue, ahead.outcome, now)) return { kind: 'wait' }
  const next = queue.waiting[0]
  if (!next) return { kind: 'wait' }

  const clean = ahead.outcome === OUTCOME_DONE || ahead.outcome === OUTCOME_NONE
  if (!clean && next.afterSuccess) return { kind: 'hold', queue: { ...queue, held: true, heldWhy: ahead.outcome, heldName: queue.runName } }

  // Something else is going in this working copy: the turn stands behind the newest of them.
  const beside = ahead.going.filter((run) => run.id !== queue.runId).sort((a, b) => b.startedAt - a.startedAt)[0]
  if (beside) return { kind: 'follow', queue: { ...queue, runId: beside.id, runName: beside.name, raisedAt: now } }

  return {
    kind: 'start',
    entry: next,
    queue: { ...queue, waiting: queue.waiting.slice(1), runId, runName: next.scenarioName, raisedAt: now },
  }
}

/** The turn was taken and the run would not start: back to the head, wearing the reason, and the queue stops. */
export const refused = (queue: ScenarioQueueState, entry: ScenarioQueued, why: string): ScenarioQueueState => ({
  ...queue,
  waiting: [{ ...entry, failure: why }, ...queue.waiting.filter((other) => other.id !== entry.id)],
  runId: '',
  runName: '',
  raisedAt: 0,
  held: true,
  heldWhy: why,
  heldName: entry.scenarioName,
})

/**
 * Drop the turns whose scenario is on neither shelf, and follow the ones that moved shelf. A shelf that could
 * not be read (undefined) is not a shelf with nothing on it: then nothing is dropped.
 */
export const keepOnly = (queue: ScenarioQueueState, project: Scenario[] | undefined, user: Scenario[] | undefined): ScenarioQueueState => {
  const seen = new Map<string, Scenario[]>()
  for (const scenario of [...(project ?? []), ...(user ?? [])]) seen.set(scenario.id, [...(seen.get(scenario.id) ?? []), scenario])
  let changed = false
  const kept: ScenarioQueued[] = []
  for (const entry of queue.waiting) {
    const found = seen.get(entry.scenarioId) ?? []
    if (found.length === 1) {
      if (found[0].scope !== entry.scope) changed = true
      kept.push({ ...entry, scope: found[0].scope })
    } else if (found.length > 1 || !project || !user) kept.push(entry)
    else changed = true
  }
  return changed ? { ...queue, waiting: kept } : queue
}
