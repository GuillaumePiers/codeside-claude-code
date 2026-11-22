import type { Scenario, ScenarioQueueState, ScenarioQueued } from '../../../webview/src/protocol'
import { MachineFile } from './MachineFile'
import { type QueueAhead, type QueueMove, emptyQueue, keepOnly, readQueue, refused, step } from './QueueRules'

/**
 * A project's scenario queue, on the machine beside its runs: `~/.codeside/scenario-queues/<project>/queue.json`.
 * Ported from QueueStore.kt.
 *
 * Every window open on the project shares the file, so a turn is written as taken before anything is raised.
 * A missing file is an empty queue; one that cannot be read is not, and is never written over.
 */
export class QueueStore {
  private readonly disk: MachineFile

  constructor(root: string, workingDirectory: string | undefined, log: (line: string) => void = () => {}) {
    this.disk = new MachineFile(root, 'scenario-queues', workingDirectory, 'queue.json', log)
  }

  get file(): string {
    return this.disk.file
  }

  /** What the file says, or undefined when it could not be read. */
  stored(): ScenarioQueueState | undefined {
    return this.disk.underLock(() => this.read())
  }

  /** Change it; whether the change reached the disk. */
  edit(change: (queue: ScenarioQueueState) => ScenarioQueueState): boolean {
    return this.disk.underLock(() => {
      const current = this.read()
      if (!current) return false
      const wanted = change(current)
      return wanted === current || this.disk.write(wanted)
    })
  }

  /** Drop the turns whose scenario is gone; the queue as the disk has it afterwards, undefined if unreadable. */
  keepOnly(project: Scenario[] | undefined, user: Scenario[] | undefined): ScenarioQueueState | undefined {
    return this.disk.underLock(() => {
      const current = this.read()
      if (!current) return undefined
      const wanted = keepOnly(current, project, user)
      return wanted === current || !this.disk.write(wanted) ? current : wanted
    })
  }

  /** Take the next turn under the hold; `ahead` is asked about the queue the decision is made on. */
  claimNext(ahead: (queue: ScenarioQueueState) => QueueAhead, runId: string, now: number): QueueMove {
    return this.disk.underLock(() => {
      const current = this.read()
      if (!current) return { kind: 'wait' }
      const decided = step(current, ahead(current), runId, now)
      if (decided.kind === 'wait') return decided
      return this.disk.write(decided.queue) ? decided : { kind: 'wait' }
    })
  }

  /** The turn was taken and nothing could be raised: put it back, read afresh, and stop the queue. */
  putBack(entry: ScenarioQueued, why: string): boolean {
    return this.disk.underLock(() => {
      const current = this.read()
      return current ? this.disk.write(refused(current, entry, why)) : false
    })
  }

  private read(): ScenarioQueueState | undefined {
    const stored = this.disk.read()
    if (stored.kind === 'missing') return emptyQueue()
    return stored.kind === 'json' ? readQueue(stored.value) : undefined
  }
}
