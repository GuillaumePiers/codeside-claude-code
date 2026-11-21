import type { Scenario } from '../../../webview/src/protocol'
import { cardRuns, missingInputs, runnable } from '../../../webview/src/scenarios/rules'
import { readPage, transcriptFile } from '../History'
import type { RunStore } from './RunStore'
import type { ScenarioConversations } from './ScenarioConversations'
import { type EngineLaunch, ScenarioEngine, carryOnPoint } from './ScenarioEngine'
import { type StoredRun, finished, summarise } from './ScenarioRun'
import { ScenarioStore, newId, normalizeScope } from './ScenarioStore'

type Message = Record<string, unknown>

const str = (value: unknown): string => (typeof value === 'string' ? value : '')

/** Redraw often, write rarely, and say what is going once a second. */
const REDRAW_MS = 250
const WRITE_MS = 2_000
const LIVE_MS = 1_000

/** What a run's start needs from the hub: how to raise its processes on which account, or why it cannot. */
export type LaunchAnswer = { launch: EngineLaunch; account: string } | { refused: string }

export interface ScenarioDeskOptions {
  launch: () => Promise<LaunchAnswer>
  /** Another account's environment, for a run that follows the person's choice; undefined when it will not resolve. */
  environment: (account: string) => Record<string, string> | undefined
  labelOf: (account: string) => string
  conversations: ScenarioConversations
  log: (line: string) => void
}

interface Live {
  engine: ScenarioEngine
  dirty: boolean
  lastWrite: number
}

/** The answers a run starts with: every declared input, empty when not given, and anything else given. */
const answersOf = (scenario: Scenario, values: Record<string, string>): Record<string, string> => {
  const declared = scenario.inputs.map((input) => input.name).filter((name) => name.trim())
  const answers: Record<string, string> = {}
  for (const name of declared) answers[name] = values[name] ?? ''
  for (const [name, value] of Object.entries(values)) if (!(name in answers)) answers[name] = value
  return answers
}

/**
 * The page's scenario messages. Ported from ScenarioDesk.kt: the shelves, the runs kept on the disk (opening
 * one, its star, deleting it, reading a step's log), and the runs going now - started, answered, stopped,
 * redrawn and written down as they move.
 */
export class ScenarioDesk {
  private repaired = false
  private readonly live = new Map<string, Live>()
  private beat?: NodeJS.Timeout
  private lastLive = 0

  constructor(
    private readonly store: ScenarioStore,
    private readonly runs: RunStore,
    private readonly cwd: string,
    private readonly post: (message: unknown) => void,
    private readonly options: ScenarioDeskOptions,
  ) {}

  /** The window is going: every run's processes go with it; the records are closed at the next start. */
  dispose(): void {
    for (const holder of this.live.values()) holder.engine.abandon()
    this.live.clear()
    if (this.beat) clearInterval(this.beat)
    this.beat = undefined
  }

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
      case 'scenarioRun':
        void this.start(str(message.id), str(message.scope), message.inputs)
        return true
      case 'scenarioAnswer':
        this.live.get(str(message.runId))?.engine.answer(message.allow === true, str(message.text))
        return true
      case 'scenarioStop':
        this.live.get(str(message.runId))?.engine.stop()
        return true
      case 'scenarioTell': {
        const holder = this.live.get(str(message.runId))
        const images = Array.isArray(message.images)
          ? (message.images as unknown[]).filter((i): i is { mediaType: string; data: string } => Boolean(i) && typeof i === 'object' && typeof (i as Record<string, unknown>).data === 'string')
          : []
        if (!holder || !holder.engine.tell(str(message.text), images, message.tokens)) this.outcome('runOver')
        return true
      }
      case 'scenarioPause':
        this.live.get(str(message.runId))?.engine.pause()
        return true
      case 'scenarioResume':
        this.live.get(str(message.runId))?.engine.resume()
        return true
      case 'scenarioContinue':
        void this.carryOn(str(message.runId))
        return true
      case 'scenarioOpen': {
        const going = this.live.get(str(message.runId))?.engine.run
        if (going) {
          this.post({ type: 'scenarioRun', run: going })
          return true
        }
        const run = this.runs.read(str(message.runId))
        if (run) this.post({ type: 'scenarioRun', run })
        else this.outcome('runGone')
        return true
      }
      case 'scenarioRunDelete':
        if (this.live.has(str(message.runId))) {
          this.outcome('runBusy')
          return true
        }
        this.runs.delete(str(message.runId))
        this.sendList()
        return true
      case 'scenarioRunStar':
        if (this.live.has(str(message.runId))) this.outcome('runBusy')
        else if (!this.runs.star(str(message.runId), message.starred === true)) this.outcome('runGone')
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
      this.runs.repairAbandoned(new Set(this.live.keys()))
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

  // --- Running ------------------------------------------------------------------------------------------

  private async start(id: string, scope: string, given: unknown): Promise<void> {
    const scenario = this.store.find(id, scope)
    if (!scenario) return this.outcome('scenarioGone')
    if (!runnable(scenario)) return this.outcome('scenarioBroken')
    const values: Record<string, string> = {}
    if (given && typeof given === 'object') for (const [name, value] of Object.entries(given)) if (typeof value === 'string') values[name] = value
    if (missingInputs(scenario, values).length > 0) return this.outcome('scenarioMissingInput')
    const answer = await this.options.launch()
    if ('refused' in answer) return this.outcome(answer.refused)

    const record: StoredRun = {
      id: newId(),
      scenarioId: scenario.id,
      scenarioName: scenario.name,
      scope: scenario.scope,
      snapshot: scenario,
      startedAt: Date.now(),
      finishedAt: 0,
      state: 'starting',
      runFrom: '',
      inputs: answersOf(scenario, values),
      total: cardRuns(scenario),
      headConversationId: '',
      steps: [],
      notes: [],
      question: null,
      failure: '',
      error: '',
      cost: 0,
      tokens: 0,
    }
    const holder = this.hold(record, answer.launch, answer.account)
    this.runs.keep(record)
    this.post({ type: 'scenarioStarted', runId: record.id })
    this.sendLive()
    this.startBeating()
    try {
      holder.engine.begin()
    } catch (error) {
      this.options.log(`scenarios: a run would not start: ${String(error)}`)
      holder.engine.abandon()
      this.live.delete(record.id)
      this.runs.keep({ ...record, state: 'failed', failure: 'crashed', finishedAt: Date.now() })
      this.sendLive()
    }
    this.sendList()
  }

  /** A run's engine, watched by the heartbeat while it goes. */
  private hold(record: StoredRun, launch: EngineLaunch, account: string): Live {
    const holder: Live = {
      engine: new ScenarioEngine({
        launch,
        run: record,
        account,
        environment: this.options.environment,
        labelOf: this.options.labelOf,
        onChange: () => {
          holder.dirty = true
        },
        onFinished: (done) => this.ended(done),
        noteConversation: (conversation) => this.options.conversations.note(conversation),
        log: this.options.log,
      }),
      dirty: false,
      lastWrite: Date.now(),
    }
    this.live.set(record.id, holder)
    return holder
  }

  /** A run that was stopped or fell over, picked up where it stood (`scenarioContinue`). */
  private async carryOn(runId: string): Promise<void> {
    if (this.live.has(runId)) return this.outcome('runBusy')
    const record = this.runs.read(runId)
    if (!record) return this.outcome('runGone')
    if (!finished(record.state)) return this.outcome('runBusy')
    if (!carryOnPoint(record)) return this.outcome('runNotResumable')
    const answer = await this.options.launch()
    if ('refused' in answer) return this.outcome(answer.refused)
    if (this.live.has(runId)) return this.outcome('runBusy')
    const holder = this.hold(record, answer.launch, answer.account)
    this.sendLive()
    this.startBeating()
    try {
      holder.engine.carryOn()
    } catch (error) {
      this.options.log(`scenarios: a run would not carry on: ${String(error)}`)
      holder.engine.abandon()
      this.live.delete(runId)
      this.runs.keep({ ...record, state: 'failed', failure: 'crashed', finishedAt: Date.now() })
      this.sendLive()
    }
    if (this.live.has(runId)) this.runs.keep(holder.engine.run)
    this.sendList()
  }

  /** The person chose another account: every run going follows, as every tab does. */
  followAccount(account: string): void {
    for (const holder of this.live.values()) holder.engine.follow(account)
  }

  private ended(record: StoredRun): void {
    this.live.delete(record.id)
    this.runs.keep(record)
    this.post({ type: 'scenarioRun', run: record })
    this.sendLive()
    this.sendList()
    if (this.live.size === 0 && this.beat) {
      clearInterval(this.beat)
      this.beat = undefined
    }
  }

  private startBeating(): void {
    if (this.beat) return
    this.beat = setInterval(() => this.pulse(), REDRAW_MS)
    this.beat.unref()
  }

  /** The heartbeat of the runs going: their timelines redrawn as they move, their records written every couple of seconds. */
  private pulse(): void {
    const now = Date.now()
    if (now - this.lastLive >= LIVE_MS) this.sendLive()
    for (const holder of this.live.values()) {
      if (!holder.dirty) continue
      holder.dirty = false
      this.post({ type: 'scenarioRun', run: holder.engine.run })
      if (now - holder.lastWrite >= WRITE_MS) {
        holder.lastWrite = now
        this.runs.keep(holder.engine.run, now)
      }
    }
  }

  /** What is going right now, as summaries - a few hundred bytes, for every screen not on a timeline. */
  private sendLive(): void {
    this.lastLive = Date.now()
    this.post({ type: 'scenarioLive', runs: [...this.live.values()].map((holder) => summarise(holder.engine.run)) })
  }

  private outcome(code: string): void {
    this.post({ type: 'scenarioOutcome', ok: false, code })
  }
}
