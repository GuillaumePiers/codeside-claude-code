import type { Scenario, ScenarioQueueState, ScenarioQueued, ScenarioSchedule } from '../../../webview/src/protocol'
import { cardRuns, missingInputs, runnable } from '../../../webview/src/scenarios/rules'
import { shellWord } from '../../../webview/src/shellWords'
import { notices, type Notices } from '../Notices'
import * as fs from 'node:fs'
import * as path from 'node:path'
import { commandFiles, frontmatterOf, pluginFolders } from '../Commands'
import { claudeHome, readPage, transcriptFile } from '../History'
import { AiRuns } from '../search/AiRuns'
import type { RunStore } from './RunStore'
import type { ScenarioConversations } from './ScenarioConversations'
import * as QueueRules from './QueueRules'
import { type SkillRule, writeScenario } from './ScenarioAuthor'
import type { QueueStore } from './QueueStore'
import { type EngineLaunch, ScenarioEngine, carryOnPoint } from './ScenarioEngine'
import { type StoredRun, finished, summarise } from './ScenarioRun'
import * as Hours from './ScheduleRules'
import type { ScheduleStore } from './ScheduleStore'
import { ScenarioStore, newId, normalizeScope } from './ScenarioStore'

type Message = Record<string, unknown>

const str = (value: unknown): string => (typeof value === 'string' ? value : '')

/** Redraw often, write rarely, and say what is going once a second. */
const REDRAW_MS = 250
const WRITE_MS = 2_000
const LIVE_MS = 1_000
/** The scheduled hours' clock, and the queue's own beat for when nothing is ending. */
const CLOCK_MS = 30_000
/** How much of a run's first answer names it in a notification. */
const MARK_CHARS = 40

/** What a run's start needs from the hub: how to raise its processes on which account, or why it cannot. */
export type LaunchAnswer = { launch: EngineLaunch; account: string } | { refused: string }

/** What writing a scenario needs from the hub: the CLI, the account and the model, or why it cannot. */
export type AuthorAnswer =
  | { executable: string; env: Record<string, string>; model: string; effort: string; settingSources?: string }
  | { refused: string }

export interface ScenarioDeskOptions {
  /** How a model is raised to write a scenario; without it a draft is refused. */
  author?: () => AuthorAnswer
  launch: () => Promise<LaunchAnswer>
  /** Another account's environment, for a run that follows the person's choice; undefined when it will not resolve. */
  environment: (account: string) => Record<string, string> | undefined
  labelOf: (account: string) => string
  conversations: ScenarioConversations
  /** The project's queue; without it the queue messages are refused. */
  queue?: QueueStore
  /** The project's scheduled hours; without them the schedule messages are refused. */
  schedules?: ScheduleStore
  /** A word in the editor's own corner, for a run nobody may be looking at. */
  notify?: (title: string, body: string) => void
  /** The panel's language, for those notifications. */
  language?: () => string
  clockMs?: number
  now?: () => number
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

/** A run's first answer as a name: a link by the last part of its path. Ported from AnswerLabel.kt. */
export const answerLabel = (inputs: Record<string, string>, chars: number): string => {
  const line = (Object.values(inputs).find((value) => value.trim()) ?? '').split('\n')[0]?.trim() ?? ''
  if (!/^https?:\/\/\S+$/i.test(line)) return line.slice(0, chars)
  let url: URL
  try {
    url = new URL(line)
  } catch {
    return line.slice(0, chars)
  }
  const parts = url.pathname.split('/').filter((part) => part !== '').map((part) => {
    try {
      return decodeURIComponent(part)
    } catch {
      return part
    }
  })
  const last = parts[parts.length - 1]
  if (!last) return (url.hostname.replace(/^www\./, '') || line).slice(0, chars)
  return (/^\d+$/.test(last) && parts.length > 1 ? `${parts[parts.length - 2]}/${last}` : last).slice(0, chars)
}

const ERROR_LIMIT = 160
const shortError = (message: string): string => {
  const line = message.split('\n').map((l) => l.trim()).find((l) => l) ?? shellWord('scenarioDraftFailed')
  return line.length > ERROR_LIMIT ? `${line.slice(0, ERROR_LIMIT)}…` : line
}

const yes = (value: string): boolean => ['true', 'yes'].includes(value.trim().toLowerCase())
const no = (value: string): boolean => ['false', 'no'].includes(value.trim().toLowerCase())

/** Every skill and command found here, with the door it is called through, for the writer of a scenario. */
export const skillRules = (workingDirectory: string): Map<string, SkillRule> => {
  const rules = new Map<string, SkillRule>()
  for (const [name, file] of commandFiles(workingDirectory)) {
    const field = frontmatterOf(file)
    rules.set(name, {
      description: field('description'),
      argumentHint: field('argument-hint'),
      modelInvocable: !yes(field('disable-model-invocation')),
      userInvocable: !no(field('user-invocable')),
      file,
    })
  }
  return rules
}

const clockOf = (at: number): string => {
  const time = new Date(at)
  return [time.getHours(), time.getMinutes(), time.getSeconds()].map((n) => String(n).padStart(2, '0')).join(':')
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
  private clock?: NodeJS.Timeout
  private lastLive = 0
  /** The scenarios a model is writing now, so that Cancel means something. */
  private readonly drafts = new AiRuns<() => void>((stop) => stop())
  /** Runs the queue has written down and is raising, not live yet. */
  private readonly raising = new Set<string>()

  constructor(
    private readonly store: ScenarioStore,
    private readonly runs: RunStore,
    private readonly cwd: string,
    private readonly post: (message: unknown) => void,
    private readonly options: ScenarioDeskOptions,
  ) {
    // Closed now rather than at the first look: the queue reads how the last run ended.
    this.repair()
    if (options.queue || options.schedules) {
      this.clock = setInterval(() => void this.onClock(), options.clockMs ?? CLOCK_MS)
      this.clock.unref()
    }
  }

  private repair(): void {
    if (this.repaired) return
    this.repaired = true
    this.runs.repairAbandoned(new Set(this.live.keys()))
  }

  /** The window is going: every run's processes go with it; the records are closed at the next start. */
  dispose(): void {
    for (const holder of this.live.values()) holder.engine.abandon()
    this.live.clear()
    if (this.beat) clearInterval(this.beat)
    this.beat = undefined
    if (this.clock) clearInterval(this.clock)
    this.clock = undefined
    this.drafts.stopAll()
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
      case 'scenarioQueue':
        void this.enqueue(str(message.id), str(message.scope), message.inputs, message.afterSuccess !== false)
        return true
      case 'scenarioQueueRemove':
        this.editQueue((queue) => QueueRules.remove(queue, str(message.entryId)))
        return true
      case 'scenarioQueueMove':
        this.editQueue((queue) => QueueRules.move(queue, str(message.entryId), typeof message.by === 'number' ? message.by : 0))
        return true
      case 'scenarioQueueMode':
        this.editQueue((queue) => QueueRules.mode(queue, str(message.entryId), message.afterSuccess !== false))
        return true
      case 'scenarioQueueClear':
        this.editQueue(QueueRules.clear)
        return true
      case 'scenarioDraft':
        void this.draft(str(message.id), str(message.description))
        return true
      case 'scenarioDraftCancel':
        this.drafts.cancel(str(message.id))
        return true
      case 'scenarioSchedule':
        this.schedule(message)
        return true
      case 'scenarioUnschedule': {
        const hours = this.options.schedules
        const gone = hours?.remove(str(message.scheduleId)) ?? false
        this.sendList()
        if (!gone) this.outcome('schedulesNotWritten')
        return true
      }
      case 'scenarioQueueGoOn':
        if (this.editQueue(QueueRules.letGo)) void this.stepQueue()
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
    this.repair()
    const project = this.store.shelf('project')
    const user = this.store.shelf('user')
    // An hour of a deleted scenario goes with it; undefined is a file that could not be read, not "no hours".
    const hours = this.options.schedules ? this.options.schedules.keepOnly(project, user) : []
    this.post({
      type: 'scenarios',
      scenarios: [...(project ?? []), ...(user ?? [])],
      runs: this.runs.summaries(),
      schedules: hours ?? [],
      schedulesUnread: hours === undefined,
      // Whether there is a repository to put a shared scenario in at all.
      canShare: this.store.projectDirectory() !== undefined,
    })
    // A turn whose scenario was deleted is dropped; one whose shelf could not be read is kept.
    if (this.options.queue) this.sendQueue(this.options.queue.keepOnly(project, user) ?? null)
  }

  /** The queue as the disk has it; null when the file could not be read, which is not an empty queue. */
  private sendQueue(known?: ScenarioQueueState | null): void {
    const queue = this.options.queue
    if (!queue) return
    const stored = known === undefined ? queue.stored() : (known ?? undefined)
    this.post({ type: 'scenarioQueue', queue: stored ?? QueueRules.emptyQueue(), queueUnread: stored === undefined })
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
    const refusal = await this.raise(id, scope, given, newId(), '')
    if (refusal) this.outcome(refusal)
  }

  /** The scenario, and the answers given to it, or the word for why it cannot run. */
  private checked(id: string, scope: string, given: unknown): { scenario: Scenario; values: Record<string, string> } | string {
    const scenario = this.store.find(id, scope)
    if (!scenario) return 'scenarioGone'
    if (!runnable(scenario)) return 'scenarioBroken'
    const values: Record<string, string> = {}
    if (given && typeof given === 'object') for (const [name, value] of Object.entries(given)) if (typeof value === 'string') values[name] = value
    if (missingInputs(scenario, values).length > 0) return 'scenarioMissingInput'
    return { scenario, values }
  }

  /** Raise a run under the given id; the word for why not, or undefined once it is going. */
  /** `from` is the scheduled hour it came from; `scheduled` when nobody pressed anything this second. */
  private async raise(id: string, scope: string, given: unknown, runId: string, from: string, scheduled = from !== ''): Promise<string | undefined> {
    const checked = this.checked(id, scope, given)
    if (typeof checked === 'string') return checked
    const { scenario, values } = checked
    const answer = await this.options.launch()
    if ('refused' in answer) return answer.refused

    const record: StoredRun = {
      id: runId,
      scenarioId: scenario.id,
      scenarioName: scenario.name,
      scope: scenario.scope,
      snapshot: scenario,
      startedAt: Date.now(),
      finishedAt: 0,
      state: 'starting',
      runFrom: from,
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
    this.post({ type: 'scenarioStarted', runId: record.id, ...(scheduled ? { scheduled: true } : {}) })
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
    return undefined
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
        notify: (body) => this.announce(this.markOf(holder.engine.run), body),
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
    // A queue that stopped on this run stands behind it again.
    void this.stepQueue()
  }

  /** The person chose another account: every run going follows, as every tab does. */
  followAccount(account: string): void {
    for (const holder of this.live.values()) holder.engine.follow(account)
  }

  private ended(record: StoredRun): void {
    const said = this.markOf(record)
    this.live.delete(record.id)
    this.runs.keep(record)
    this.post({ type: 'scenarioRun', run: record })
    this.sendLive()
    this.sendList()
    if (this.live.size === 0 && this.beat) {
      clearInterval(this.beat)
      this.beat = undefined
    }
    const words = this.words()
    this.announce(said, record.state === 'done' ? words.runFinished : record.state === 'stopped' ? words.runStopped : record.error.trim() || words.runFailed)
    void this.stepQueue()
  }

  // --- The queue ----------------------------------------------------------------------------------------

  /** On the end of the queue; refused now, while somebody is looking, rather than when its turn comes. */
  private async enqueue(id: string, scope: string, given: unknown, afterSuccess: boolean): Promise<void> {
    const queue = this.options.queue
    if (!queue) return this.outcome('queueNotWritten')
    const checked = this.checked(id, scope, given)
    if (typeof checked === 'string') return this.outcome(checked)
    const { scenario, values } = checked
    const entry: ScenarioQueued = {
      id: newId(),
      scenarioId: scenario.id,
      scope: scenario.scope,
      scenarioName: scenario.name,
      inputs: answersOf(scenario, values),
      afterSuccess,
      addedAt: Date.now(),
      failure: '',
    }
    if (!queue.edit((current) => QueueRules.put(current, entry, this.outcomeOf(current), Date.now()))) {
      this.sendQueue()
      return this.outcome('queueNotWritten')
    }
    this.sendQueue()
    await this.stepQueue()
  }

  /** Change the queue; told either way, as the disk has it. */
  private editQueue(change: (queue: ScenarioQueueState) => ScenarioQueueState): boolean {
    const queue = this.options.queue
    if (!queue) {
      this.outcome('queueNotWritten')
      return false
    }
    const written = queue.edit(change)
    this.sendQueue()
    if (!written) this.outcome('queueNotWritten')
    return written
  }

  /** One step: raise the next turn, stand behind a run, stop, or nothing. The turn is written as taken first. */
  private async stepQueue(): Promise<void> {
    const queue = this.options.queue
    if (!queue) return
    const runId = newId()
    let decided: QueueRules.QueueMove
    try {
      decided = queue.claimNext((current) => this.aheadOf(current), runId, Date.now())
    } catch (error) {
      this.options.log(`scenarios: the queue stumbled: ${String(error)}`)
      return
    }
    if (decided.kind === 'wait') return
    this.sendQueue(decided.queue)
    if (decided.kind === 'follow') return
    if (decided.kind === 'hold') {
      const words = this.words()
      this.announce(words.queueTitle, decided.queue.heldName ? words.queueHeld(decided.queue.heldName) : words.queueHeldPrevious)
      return
    }
    const { entry } = decided
    this.raising.add(runId)
    let refusal: string | undefined
    try {
      refusal = await this.raise(entry.scenarioId, entry.scope, entry.inputs, runId, '', true)
    } catch (error) {
      refusal = 'crashed'
      this.options.log(`scenarios: a queued run would not start: ${String(error)}`)
    } finally {
      this.raising.delete(runId)
    }
    if (!refusal) return
    queue.putBack(entry, refusal)
    this.sendQueue()
    this.announce(this.words().queueTitle, this.words().queueNotStarted(entry.scenarioName))
  }

  private aheadOf(queue: ScenarioQueueState): QueueRules.QueueAhead {
    const outcome = this.outcomeOf(queue)
    const asked = !queue.held && queue.waiting.length > 0 && outcome !== QueueRules.OUTCOME_GOING
    return { outcome, going: asked ? this.goingBeside(queue.runId) : [] }
  }

  /** Every run of this project going now but [except]: this window's first, the disk for the other windows'. */
  private goingBeside(except: string): QueueRules.QueueGoing[] {
    const here = [...this.live.values()].map((holder) => holder.engine.run).filter((run) => run.id !== except)
    if (here.length > 0) return here.map((run) => ({ id: run.id, name: run.scenarioName, startedAt: run.startedAt }))
    return this.runs
      .summaries()
      .filter((summary) => summary.id !== except && !finished(summary.state))
      .map((summary) => ({ id: summary.id, name: summary.scenarioName, startedAt: summary.startedAt }))
  }

  private outcomeOf(queue: ScenarioQueueState): string {
    if (!queue.runId) return QueueRules.OUTCOME_NONE
    if (this.live.has(queue.runId) || this.raising.has(queue.runId)) return QueueRules.OUTCOME_GOING
    const record = this.runs.read(queue.runId)
    if (!record) return QueueRules.OUTCOME_UNKNOWN
    return finished(record.state) ? record.state : QueueRules.OUTCOME_GOING
  }

  // --- Written by a model --------------------------------------------------------------------------------

  /** A scenario written from a description, handed back as a draft: nothing is saved here. */
  private async draft(id: string, description: string): Promise<void> {
    if (!id) return
    this.drafts.asked(id)
    const drafted = (body: Record<string, unknown>): void => {
      if (!this.drafts.finished(id)) this.post({ type: 'scenarioDrafted', id, ...body })
    }
    const answer = this.options.author?.() ?? { refused: shellWord('scenariosUnwritable') }
    if ('refused' in answer) return drafted({ error: answer.refused })
    const home = claudeHome()
    const plugins = pluginFolders(home).map((plugin) => plugin.installPath)
    const readable = [path.join(home, 'skills'), path.join(home, 'commands'), ...plugins].filter((directory, at, all) => {
      try {
        return all.indexOf(directory) === at && fs.statSync(directory).isDirectory()
      } catch {
        return false
      }
    })
    // Taken back before anything was raised: never started, never paid for.
    if (this.drafts.isCancelled(id)) {
      this.drafts.finished(id)
      return
    }
    await writeScenario({
      executable: answer.executable,
      cwd: this.cwd,
      description,
      scope: this.store.projectDirectory() !== undefined ? 'project' : 'user',
      model: answer.model,
      effort: answer.effort,
      skills: skillRules(this.cwd),
      readable,
      settingSources: answer.settingSources,
      env: answer.env,
      onStarted: (stop) => this.drafts.started(id, stop),
      onError: (error) => {
        this.options.log(`scenarios: a scenario could not be written: ${error}`)
        drafted({ error: shortError(error) })
      },
      onResult: (scenario) => drafted({ scenario }),
    })
  }

  // --- The hours ----------------------------------------------------------------------------------------

  private now(): number {
    return this.options.now?.() ?? Date.now()
  }

  /** Add an hour or change one; refused now, while somebody is looking, rather than when it comes. */
  private schedule(message: Message): void {
    const hours = this.options.schedules
    if (!hours) return this.outcome('schedulesNotWritten')
    const checked = this.checked(str(message.scenarioId), str(message.scope), message.inputs)
    if (typeof checked === 'string') return this.outcome(checked)
    const { scenario, values } = checked
    const number = (value: unknown, fallback: number): number => (typeof value === 'number' && Number.isFinite(value) ? value : fallback)
    const wanted: ScenarioSchedule = {
      id: str(message.scheduleId),
      scenarioId: scenario.id,
      scope: scenario.scope,
      at: Math.min(Math.max(Math.round(number(message.at, 0)), 0), 24 * 60 - 1),
      repeat: Hours.normalizeRepeat(message.repeat),
      weekday: Math.min(Math.max(Math.round(number(message.weekday, 1)), 1), 7),
      inputs: answersOf(scenario, values),
      nextAt: 0,
      lastAt: 0,
      missedAt: 0,
    }
    const kept = (hours.stored() ?? []).find((one) => one.id && one.id === wanted.id)
    const stored = hours.put({ ...wanted, lastAt: kept?.lastAt ?? 0, missedAt: kept?.missedAt ?? 0, nextAt: Hours.next(wanted, this.now()) })
    this.sendList()
    if (!stored) this.outcome('schedulesNotWritten')
  }

  private ticking = false

  private async onClock(): Promise<void> {
    if (this.ticking) return
    this.ticking = true
    try {
      await this.tickHours()
      await this.stepQueue()
    } catch (error) {
      this.options.log(`scenarios: the clock stumbled: ${String(error)}`)
    } finally {
      this.ticking = false
    }
  }

  /** Every hour that has come: taken in the file first (another window may take it), then raised or marked. */
  private async tickHours(): Promise<void> {
    const hours = this.options.schedules
    if (!hours) return
    const now = this.now()
    let moved = false
    for (const hour of hours.stored() ?? []) {
      const dueAt = hour.nextAt
      const ripe = Hours.due(hour, now)
      if (!ripe && !Hours.missed(hour, now)) continue
      if (!hours.claimHour(hour.id, dueAt, Hours.armed(hour, now))) continue
      moved = true
      // A run this very hour raised before may still stand on a question: then the hour is a miss, not a pile.
      const busy = [...this.live.values()].some((holder) => holder.engine.run.runFrom === hour.id)
      let refusal: string | undefined
      if (!ripe) refusal = 'missed'
      else if (busy) refusal = 'busy'
      else {
        try {
          refusal = await this.raise(hour.scenarioId, hour.scope, hour.inputs, newId(), hour.id)
        } catch (error) {
          refusal = 'crashed'
          this.options.log(`scenarios: a scheduled run would not start: ${String(error)}`)
        }
      }
      hours.settle(hour.id, dueAt, now, refusal === undefined)
      if (refusal && refusal !== 'missed') {
        const name = this.store.find(hour.scenarioId, hour.scope)?.name ?? hour.scenarioId
        const words = this.words()
        this.announce(words.scheduleTitle, refusal === 'busy' ? words.scheduleBusy(name) : words.scheduleRefused(name, refusal))
      }
    }
    if (moved) this.sendList()
  }

  // --- Notifications ------------------------------------------------------------------------------------

  /** A run's name for a notification: its first answer, and the second it started when that is not enough. */
  private markOf(record: StoredRun): string {
    const answer = answerLabel(record.inputs, MARK_CHARS)
    const crowded = [...this.live.values()].filter((holder) => holder.engine.run.scenarioId === record.scenarioId).length > 1
    const said = [answer, !answer || crowded ? clockOf(record.startedAt) : ''].filter((part) => part).join(' · ')
    return said ? `${record.scenarioName} - ${said}` : record.scenarioName
  }

  private words(): Notices {
    try {
      return notices(this.options.language?.() ?? 'en')
    } catch {
      return notices('en')
    }
  }

  private announce(title: string, body: string): void {
    try {
      this.options.notify?.(title, body)
    } catch (error) {
      this.options.log(`scenarios: a notification failed: ${String(error)}`)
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
