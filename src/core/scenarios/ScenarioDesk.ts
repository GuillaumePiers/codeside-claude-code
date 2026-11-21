import { ScenarioStore, normalizeScope } from './ScenarioStore'

type Message = Record<string, unknown>

const str = (value: unknown): string => (typeof value === 'string' ? value : '')

/**
 * The page's scenario messages. Ported from ScenarioDesk.kt - for now the shelves alone (lot S1a): listing,
 * saving, deleting, duplicating, dragging a row and fetching one whole. Running comes with the engine.
 */
export class ScenarioDesk {
  constructor(
    private readonly store: ScenarioStore,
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

  /** Both shelves; the runs and the hours come with the engine and the schedule. */
  sendList(): void {
    this.post({
      type: 'scenarios',
      scenarios: this.store.all(),
      runs: [],
      schedules: [],
      // Whether there is a repository to put a shared scenario in at all.
      canShare: this.store.projectDirectory() !== undefined,
    })
  }

  private outcome(code: string): void {
    this.post({ type: 'scenarioOutcome', ok: false, code })
  }
}
