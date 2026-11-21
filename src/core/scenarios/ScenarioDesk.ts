import { readPage, transcriptFile } from '../History'
import type { RunStore } from './RunStore'
import { ScenarioStore, normalizeScope } from './ScenarioStore'

type Message = Record<string, unknown>

const str = (value: unknown): string => (typeof value === 'string' ? value : '')

/**
 * The page's scenario messages. Ported from ScenarioDesk.kt: the shelves, and the runs kept on the disk
 * (opening one, its star, deleting it, reading a step's log). Running comes with the engine.
 */
export class ScenarioDesk {
  private repaired = false

  constructor(
    private readonly store: ScenarioStore,
    private readonly runs: RunStore,
    private readonly cwd: string,
    private readonly post: (message: unknown) => void,
  ) {}

  /** True when the message was the scenarios'. */
  handle(message: Message): boolean {
    switch (message.type) {
      case 'scenarios':
        this.sendList()
        return true
      case 'scenarioSave': {
        const scenario = message.scenario
        if (!scenario || typeof scenario !== 'object') {
          this.outcome('scenarioBroken')
          return true
        }
        const given = str((scenario as Message).scope)
        const stored = this.store.save(scenario, str(message.scope) || given)
        if (!stored) this.outcome('scenarioNotWritten')
        else this.post({ type: 'scenarioSaved', scenario: stored })
        this.sendList()
        return true
      }
      case 'scenarioDelete':
        if (!this.store.delete(str(message.id), str(message.scope))) this.outcome('scenarioNotDeleted')
        this.sendList()
        return true
      case 'scenarioDuplicate':
        if (!this.store.duplicate(str(message.id), str(message.scope))) this.outcome('scenarioNotWritten')
        this.sendList()
        return true
      case 'scenarioPlace': {
        // The shelves go out whichever way it went: the page drew the row where it was dropped.
        const refused = this.store.place(str(message.id), str(message.from), str(message.to), str(message.before))
        if (refused) this.outcome(refused)
        this.sendList()
        return true
      }
      case 'scenarioOpen': {
        const run = this.runs.read(str(message.runId))
        if (run) this.post({ type: 'scenarioRun', run })
        else this.outcome('runGone')
        return true
      }
      case 'scenarioRunDelete':
        this.runs.delete(str(message.runId))
        this.sendList()
        return true
      case 'scenarioRunStar':
        if (!this.runs.star(str(message.runId), message.starred === true)) this.outcome('runGone')
        this.sendList()
        return true
      case 'scenarioLog':
        this.sendLog(str(message.runId), str(message.key), str(message.conversationId), typeof message.before === 'string' ? message.before : undefined)
        return true
      case 'scenarioFetch': {
        const scope = normalizeScope(message.scope)
        const scenario = this.store.find(str(message.id), scope)
        this.post({ type: 'scenarioFetched', id: str(message.id), scope, ...(scenario ? { scenario } : {}) })
        return true
      }
      default:
        return false
    }
  }

  /** Both shelves and the runs kept on the disk; the hours come with the schedule. */
  sendList(): void {
    // A run left "going" by a window that went away is closed once, at the first look.
    if (!this.repaired) {
      this.repaired = true
      this.runs.repairAbandoned(new Set())
    }
    this.post({
      type: 'scenarios',
      scenarios: this.store.all(),
      runs: this.runs.summaries(),
      schedules: [],
      // Whether there is a repository to put a shared scenario in at all.
      canShare: this.store.projectDirectory() !== undefined,
    })
  }

  /**
   * What one step said, read off its own conversation - the end first, older pages as the screen asks, as a
   * conversation opened from the history reads. Nothing of it is copied into the run.
   */
  private sendLog(runId: string, key: string, conversationId: string, before?: string): void {
    const file = conversationId ? transcriptFile(this.cwd, conversationId) : undefined
    let page: ReturnType<typeof readPage> | undefined
    try {
      page = file ? readPage(file, before) : undefined
    } catch {
      page = undefined
    }
    const events = page?.events ?? []
    this.post({
      type: 'scenarioLog',
      runId,
      key,
      found: events.length > 0,
      events,
      ...(page?.cursor ? { cursor: page.cursor } : {}),
      ...(before ? { before } : {}),
    })
  }

  private outcome(code: string): void {
    this.post({ type: 'scenarioOutcome', ok: false, code })
  }
}
