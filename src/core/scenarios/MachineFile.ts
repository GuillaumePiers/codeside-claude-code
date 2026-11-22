import * as fs from 'node:fs'
import * as path from 'node:path'
import { projectKey } from './RunStore'

/** How long a window waits for another one's hold on the file before going ahead without it. */
const WAIT_MS = 2_000
const WAIT_STEP_MS = 20
/** A hold older than this was left by a window that went away mid-write. */
const STALE_MS = 10_000

const pause = new Int32Array(new SharedArrayBuffer(4))
const sleep = (ms: number): void => {
  Atomics.wait(pause, 0, 0, ms)
}

/** What the file had to say: nothing yet (a legitimate empty value), JSON, or something that could not be read. */
export type Stored = { kind: 'missing' } | { kind: 'unreadable' } | { kind: 'json'; value: unknown }

/**
 * One JSON file of a project's, kept on the machine (`<root>/<folder>/<project>/<name>`) and shared by every
 * VSCode window open on that project. Ported from ScenarioFile.kt.
 *
 * Read-modify-write goes under a hold on a `.lock` file beside it; writes land beside the file and are moved
 * over it, so a reader never sees half of one.
 */
export class MachineFile {
  readonly file: string

  constructor(root: string, folder: string, workingDirectory: string | undefined, name: string, private readonly log: (line: string) => void = () => {}) {
    this.file = path.join(root, folder, projectKey(workingDirectory), name)
  }

  read(): Stored {
    let content: string
    try {
      content = fs.readFileSync(this.file, 'utf8')
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { kind: 'missing' }
      this.log(`scenarios: ${path.basename(this.file)} could not be read: ${String(error)}`)
      return { kind: 'unreadable' }
    }
    if (!content.trim()) return { kind: 'unreadable' }
    try {
      return { kind: 'json', value: JSON.parse(content) as unknown }
    } catch {
      this.log(`scenarios: ${path.basename(this.file)} is not JSON`)
      return { kind: 'unreadable' }
    }
  }

  /** Whether it reached the disk. */
  write(value: unknown): boolean {
    const part = `${this.file}.part`
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true })
      fs.writeFileSync(part, JSON.stringify(value, null, 2))
      fs.renameSync(part, this.file)
      return true
    } catch (error) {
      this.log(`scenarios: ${path.basename(this.file)} could not be written: ${String(error)}`)
      return false
    }
  }

  underLock<T>(work: () => T): T {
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
