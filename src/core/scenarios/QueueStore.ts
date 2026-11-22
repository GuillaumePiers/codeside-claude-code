import * as fs from 'node:fs'
import * as path from 'node:path'
import type { Scenario, ScenarioQueueState, ScenarioQueued } from '../../../webview/src/protocol'
import { type QueueAhead, type QueueMove, emptyQueue, keepOnly, readQueue, refused, step } from './QueueRules'
import { projectKey } from './RunStore'

const FILE = 'queue.json'
/** How long a window waits for another one's hold on the file before going ahead without it. */
const WAIT_MS = 2_000
const WAIT_STEP_MS = 20
/** A hold older than this was left by a window that went away mid-write. */
const STALE_MS = 10_000

const pause = new Int32Array(new SharedArrayBuffer(4))
const sleep = (ms: number): void => {
  Atomics.wait(pause, 0, 0, ms)
}

/**
 * A project's scenario queue, on the machine beside its runs: `~/.codeside/scenario-queues/<project>/queue.json`.
 * Ported from QueueStore.kt.
 *
 * Two VSCode windows on one project share the file, so every change is read-modify-write under a hold on a
 * `.lock` file beside it, and a turn is written as taken before anything is raised. A missing file is an empty
 * queue; one that cannot be read is not, and is never written over.
 */
export class QueueStore {
  readonly file: string

  constructor(root: string, workingDirectory: string | undefined, private readonly log: (line: string) => void = () => {}) {
    this.file = path.join(root, 'scenario-queues', projectKey(workingDirectory), FILE)
  }

  /** What the file says, or undefined when it could not be read. */
  stored(): ScenarioQueueState | undefined {
    return this.underLock(() => this.read())
  }

  /** Change it; whether the change reached the disk. */
  edit(change: (queue: ScenarioQueueState) => ScenarioQueueState): boolean {
    return this.underLock(() => {
      const current = this.read()
      if (!current) return false
      const wanted = change(current)
      return wanted === current || this.write(wanted)
    })
  }

  /** Drop the turns whose scenario is gone; the queue as the disk has it afterwards, undefined if unreadable. */
  keepOnly(project: Scenario[] | undefined, user: Scenario[] | undefined): ScenarioQueueState | undefined {
    return this.underLock(() => {
      const current = this.read()
      if (!current) return undefined
      const wanted = keepOnly(current, project, user)
      return wanted === current || !this.write(wanted) ? current : wanted
    })
  }

  /** Take the next turn under the hold; `ahead` is asked about the queue the decision is made on. */
  claimNext(ahead: (queue: ScenarioQueueState) => QueueAhead, runId: string, now: number): QueueMove {
    return this.underLock(() => {
      const current = this.read()
      if (!current) return { kind: 'wait' }
      const decided = step(current, ahead(current), runId, now)
      if (decided.kind === 'wait') return decided
      return this.write(decided.queue) ? decided : { kind: 'wait' }
    })
  }

  /** The turn was taken and nothing could be raised: put it back, read afresh, and stop the queue. */
  putBack(entry: ScenarioQueued, why: string): boolean {
    return this.underLock(() => {
      const current = this.read()
      return current ? this.write(refused(current, entry, why)) : false
    })
  }

  private read(): ScenarioQueueState | undefined {
    let content: string
    try {
      content = fs.readFileSync(this.file, 'utf8')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return emptyQueue()
      this.log(`scenarios: the queue could not be read: ${String(error)}`)
      return undefined
    }
    if (!content.trim()) return undefined
    try {
      return readQueue(JSON.parse(content))
    } catch {
      this.log('scenarios: the queue file is not JSON')
      return undefined
    }
  }

  private write(queue: ScenarioQueueState): boolean {
    const part = `${this.file}.part`
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true })
      fs.writeFileSync(part, JSON.stringify(queue, null, 2))
      fs.renameSync(part, this.file)
      return true
    } catch (error) {
      this.log(`scenarios: the queue could not be written: ${String(error)}`)
      return false
    }
  }

  private underLock<T>(work: () => T): T {
    const lock = `${this.file}.lock`
    let held = false
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true })
      const until = Date.now() + WAIT_MS
      while (!held) {
        try {
          fs.closeSync(fs.openSync(lock, 'wx'))
          held = true
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'EEXIST') break
          try {
            if (Date.now() - fs.statSync(lock).mtimeMs > STALE_MS) {
              fs.rmSync(lock, { force: true })
              continue
            }
          } catch {
            continue
          }
          if (Date.now() >= until) break
          sleep(WAIT_STEP_MS)
        }
      }
    } catch {
      held = false
    }
    try {
      return work()
    } finally {
      if (held) fs.rmSync(lock, { force: true })
    }
  }
}
