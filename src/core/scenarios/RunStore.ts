import { createHash } from 'node:crypto'
import * as fs from 'node:fs'
import * as path from 'node:path'
import type { ScenarioRunSummary } from '../../../webview/src/protocol'
import { type StoredRun, abandoned, finished, summarise } from './ScenarioRun'
import { usableId } from './ScenarioStore'

const RECORD = 'run.json'
const SUMMARY = 'summary.json'

/** A project's own folder name under the machine's: short, stable, and nothing of the path in it. */
export const projectKey = (workingDirectory: string | undefined): string =>
  workingDirectory?.trim() ? createHash('sha256').update(workingDirectory).digest('hex').slice(0, 16) : 'unknown'

const readJson = <T>(file: string): T | undefined => {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8')) as T
  } catch {
    return undefined
  }
}

/**
 * The runs of one project's scenarios, out of the repository: `~/.codeside/scenario-runs/<project>/<run>/`,
 * the whole record in `run.json` and what a list draws in `summary.json`. Ported from RunStore.kt.
 */
export class RunStore {
  readonly directory: string

  constructor(root: string, workingDirectory: string | undefined, private readonly log: (line: string) => void = () => {}) {
    this.directory = path.join(root, 'scenario-runs', projectKey(workingDirectory))
  }

  private runDirectory(id: string): string | undefined {
    return usableId(id) ? path.join(this.directory, id) : undefined
  }

  private folders(): string[] {
    try {
      return fs
        .readdirSync(this.directory, { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .map((entry) => path.join(this.directory, entry.name))
    } catch {
      return []
    }
  }

  /** Newest first. */
  summaries(): ScenarioRunSummary[] {
    return this.folders()
      .map((folder) => readJson<ScenarioRunSummary>(path.join(folder, SUMMARY)))
      .filter((summary): summary is ScenarioRunSummary => summary !== undefined && typeof summary.id === 'string')
      .sort((a, b) => b.startedAt - a.startedAt)
  }

  /** Every conversation a run of this project held, oldest run first - what the history leaves out. */
  conversations(): string[] {
    return this.folders()
      .map((folder) => readJson<StoredRun>(path.join(folder, RECORD)))
      .filter((run): run is StoredRun => run !== undefined)
      .sort((a, b) => a.startedAt - b.startedAt)
      .flatMap((run) => [run.headConversationId, ...(run.steps ?? []).map((step) => step.conversationId)])
      .filter((id): id is string => typeof id === 'string' && id.trim() !== '')
  }

  read(id: string): StoredRun | undefined {
    const folder = this.runDirectory(id)
    return folder ? readJson<StoredRun>(path.join(folder, RECORD)) : undefined
  }

  keep(run: StoredRun, now = Date.now()): void {
    const folder = this.runDirectory(run.id)
    if (!folder) return
    const stamped = { ...run, writtenAt: now }
    try {
      fs.mkdirSync(folder, { recursive: true })
      fs.writeFileSync(path.join(folder, RECORD), JSON.stringify(stamped))
      fs.writeFileSync(path.join(folder, SUMMARY), JSON.stringify(summarise(stamped)))
    } catch (error) {
      this.log(`scenarios: could not write a run: ${String(error)}`)
    }
  }

  delete(id: string): boolean {
    const folder = this.runDirectory(id)
    if (!folder || !fs.existsSync(folder)) return false
    fs.rmSync(folder, { recursive: true, force: true })
    return true
  }

  star(id: string, starred: boolean): boolean {
    const run = this.read(id)
    if (!run) return false
    this.keep({ ...run, starred }, run.writtenAt ?? Date.now())
    return true
  }

  /** Runs left "going" by a window that went away, other than the ones alive here, are closed. */
  repairAbandoned(alive: Set<string>, now = Date.now()): void {
    for (const summary of this.summaries()) {
      if (finished(summary.state) || alive.has(summary.id)) continue
      const run = this.read(summary.id)
      if (run) this.keep(abandoned(run, now), now)
    }
  }
}
