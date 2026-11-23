import type { ScenarioCard, ScenarioRunMove, ScenarioRunStep, ScenarioStage } from '../../../webview/src/protocol'
import { fillInputs, fillSlots, listKey, passesOf, plan, slotsToFill } from '../../../webview/src/scenarios/rules'
import { ClaudeProcess } from '../ClaudeProcess'
import { isLimitRefusal } from '../CarryOns'
import { transcriptFile } from '../History'
import { allow, deny, parsePermission, type ToolPermission } from '../Permissions'
import { type FenceVerdict, judge } from './HeadFence'
import {
  HEAD_BRIEFING,
  NO_OBJECT,
  TAKE_OVER_BRIEFING,
  TAKE_OVER_CARRY_ON,
  anotherPassRequest,
  answerFlag,
  answerText,
  cardBriefing,
  handover,
  listRequest,
  opening,
  questionRequest,
  readEndings,
  relayed,
  takeOverRequest,
  toldMidWork,
  toldRequest,
  verdictRequest,
  withTold,
} from './HeadTalk'
import { type StoredRun, stepBegun, stepOver } from './ScenarioRun'
import { afterPass, canPutOff, expand, putOff, readList } from './StageList'
import { BackgroundWork, TurnEndings, addLive, livePiece, questionAnswers, questionOptions, questionTitle, spentIn } from './Turns'

type Event = Record<string, unknown>
type Images = { mediaType: string; data: string }[]

/** What the engine is waiting for; exactly one at a time. */
type Phase = 'opening' | 'list' | 'slots' | 'card' | 'question' | 'verdict' | 'again' | 'blocked' | 'takeover' | 'paused' | 'over'

const HEAD_PHASES: Phase[] = ['opening', 'list', 'slots', 'question', 'verdict', 'again']
const CARD_PHASES: Phase[] = ['card', 'question', 'blocked']
/** Nothing is asked of the head in these: words from the person can be answered at once. */
const WAITING_PHASES: Phase[] = ['card', 'blocked', 'paused']

const CARD_CEILING_MS = 3 * 60 * 60_000
const HEAD_CEILING_MS = 30 * 60_000
const TICK_MS = 30_000
/** How long a turn stopped for an account change may take to close before its process is replaced. */
const SWAP_GRACE_MS = 8_000
const RESUME_GRACE_MS = 3_000
/** A limit's wait longer than this ends the run rather than holding it for days. */
const LIMIT_WAIT_MS = 6 * 60 * 60_000
const UNKNOWN_RESET_MS = 15 * 60_000
const MIN_WAIT_MS = 60_000
const RESET_SLACK_MS = 30_000
const SAID_CHARS = 1200
const SUMMARY_CHARS = 4000
const NOTE_CHARS = 1200
const TOLD_CHARS = 8000
const TAKE_OVER_CHARS = 400
const AGAIN_CHARS = 600
const DETAIL_CHARS = 2000

const CARRY_ON = 'Carry on from where you stopped.'
const CARD_CARRY_ON = `${CARRY_ON} Helpers you had started in the background did not survive the stop: start again any you still need.`

const WINDOW_NAMES: Record<string, string> = {
  five_hour: '5-hour',
  seven_day: 'weekly',
  seven_day_opus: 'weekly Opus',
  seven_day_sonnet: 'weekly Sonnet',
}

/** Where a finished run is picked up: the first card begun after the last one done, or the next one. */
export const carryOnPoint = (run: StoredRun): { at: number; begun: boolean } | undefined => {
  if (!['failed', 'stopped'].includes(run.state) || !run.headConversationId) return undefined
  let lastDone = -1
  run.steps.forEach((step, index) => {
    if (step.state === 'done') lastDone = index
  })
  const cut = run.steps.findIndex((step, index) => index > lastDone && stepBegun(step.state))
  if (cut >= 0) return { at: cut, begun: true }
  return lastDone + 1 < run.steps.length ? { at: lastDone + 1, begun: false } : undefined
}

const shorten = (text: string, limit: number): string => (text.length <= limit ? text : `${text.slice(0, limit)}...`)

const clockOf = (at: number): string => {
  const d = new Date(at)
  return `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`
}

type Move = Omit<ScenarioRunMove, 'window' | 'until'> & { window?: string; until?: number }

/** A move of the run's account, as the timeline's note says it (see RunMove.inEnglish). */
export const moveInEnglish = (move: Move): string => {
  const origin = move.from || 'the Claude Code sign-in'
  const target = move.to || 'the Claude Code sign-in'
  const waiting = move.until ? `The run waits and goes on by itself at ${clockOf(move.until)}.` : 'The run waits.'
  const ranOut = move.window && WINDOW_NAMES[move.window] ? `The ${WINDOW_NAMES[move.window]} limit` : 'The usage limit'
  if (move.reason === 'choice') return `Moved the run to ${target} - the account you chose.`
  if (move.waits) return `${ranOut} of ${origin} ran out. ${waiting}`
  return `${ranOut} of ${origin} ran out. Moved the run to ${target}.`
}

/** What a head finishing a card may do: what the scenario trusts its cards with, never ask a person. */
const takeOverAnswer = (onQuestion: string, request: ToolPermission): FenceVerdict => {
  if (request.toolName === 'AskUserQuestion') {
    return { ok: false, why: 'Nobody is here to answer: you are the one who decides in this run. Decide it by the briefing and carry on.' }
  }
  if (onQuestion === 'stop') {
    return {
      ok: false,
      why:
        'This scenario leaves anything its trust does not cover to a person, and nobody is here to grant it. ' +
        'Do what the trust allows, and if the card cannot be finished without this, answer that it is not done.',
    }
  }
  return { ok: true, why: '' }
}

/** How a run's processes are raised: the CLI, the project, the account's environment and its defaults. */
export interface EngineLaunch {
  executable: string
  cwd: string
  env: Record<string, string>
  settingSources?: string
  allowBypass?: boolean
  /** The CLI knows `--append-system-prompt`; without it the briefing leads the first message. */
  appendPrompt: boolean
  defaultModel: string
  defaultEffort: string
}

export interface EngineOptions {
  launch: EngineLaunch
  run: StoredRun
  /** Something moved; called often - the desk decides how often to redraw and write. */
  onChange: (run: StoredRun) => void
  /** The run is over, however it ended. */
  onFinished: (run: StoredRun) => void
  /** A conversation of this run, to keep out of the history. */
  noteConversation: (id: string) => void
  /** The account the run starts on, another account's environment, and its name for the timeline. */
  account?: string
  environment?: (account: string) => Record<string, string> | undefined
  labelOf?: (account: string) => string
  /** A question waits for the person, said where they may see it with the panel closed. */
  notify?: (body: string) => void
  log?: (line: string) => void
  tickMs?: number
  cardCeilingMs?: number
  headCeilingMs?: number
  now?: () => number
}

/** One CLI process of the run - the head or a card - and what it says, routed to the engine. */
class Session {
  readonly process: ClaudeProcess
  conversationId = ''
  /** Taken down on purpose: what it says on its way out is not heard. */
  stopped = false
  private briefing?: string

  constructor(
    launch: EngineLaunch,
    env: Record<string, string>,
    settings: { model: string; effort: string; mode: string; briefing: string; resume?: string },
    handlers: {
      onEvent: (event: Event) => void
      onPermission: (request: ToolPermission) => void
      onWithdrawn: (requestId: string) => void
      onConversation: (id: string) => void
      onExit: () => void
    },
  ) {
    if (!launch.appendPrompt) this.briefing = settings.briefing
    const process: ClaudeProcess = new ClaudeProcess({
      executable: launch.executable,
      cwd: launch.cwd,
      model: settings.model || undefined,
      effort: settings.effort || undefined,
      mode: settings.mode || 'default',
      resume: settings.resume || undefined,
      settingSources: launch.settingSources,
      allowBypass: launch.allowBypass,
      env,
      appendSystemPrompt: launch.appendPrompt ? settings.briefing : undefined,
      onEvent: (event) => {
        if (this.stopped) return
        if (event.type === 'control_response') return process.handleControlResponse(event)
        if (event.type === 'control_cancel_request') return handlers.onWithdrawn(typeof event.request_id === 'string' ? event.request_id : '')
        const permission = parsePermission(event)
        if (permission) return handlers.onPermission(permission)
        if (event.type === 'control_request') {
          // Not a question we know: answered, so the CLI does not wait on it.
          process.send({ type: 'control_response', response: { subtype: 'error', request_id: event.request_id, error: 'Not supported here' } })
          return
        }
        if (event.type === 'system' && event.subtype === 'init' && typeof event.session_id === 'string' && event.session_id !== this.conversationId) {
          this.conversationId = event.session_id
          handlers.onConversation(event.session_id)
        }
        handlers.onEvent(event)
      },
      onStderr: () => {},
      onExit: () => {
        if (!this.stopped) handlers.onExit()
      },
    })
    this.process = process
  }

  send(text: string, images: Images = []): boolean {
    const said = this.briefing ? `${this.briefing}\n\n---\n\n${text}` : text
    this.briefing = undefined
    return this.process.sendPrompt(said, images)
  }

  answer(requestId: string, ok: boolean, message: string, input: Record<string, unknown>): void {
    this.process.respond(requestId, ok ? allow(input) : deny(message || 'Refused.'))
  }

  stop(): void {
    this.stopped = true
    this.process.kill()
  }
}

/**
 * One run of one scenario, from the head coming up to the last card being judged. Ported from
 * ScenarioEngine.kt.
 *
 * The shape belongs to this file: which stage is next, how many passes it gets, which card comes after
 * which, and the ceilings that stop a night from spending itself. The judgement belongs to the head: what to
 * put in a card's slots, whether what came back is done, what to answer a card that stopped to ask, the list
 * a stage runs over, and - when the scenario says so - the work of a card its own session could not finish.
 * A state machine driven by what the processes say; Node runs it on one thread, so no two answers race.
 */
export class ScenarioEngine {
  private current: StoredRun
  private readonly scenario
  private phase: Phase = 'opening'
  private head?: Session
  private card?: Session
  /** Whose subscription pays now, and its environment: it follows the person's choice (see [follow]). */
  private account: string
  private env: Record<string, string>
  /** Where in the steps the front of the work is. */
  private at = 0
  /** How many times the head has sent the current card back to work. */
  private nudges = 0
  /** Whether the current card's work was already handed to the head - once per card. */
  private tookOver = false
  /** The head standing now was raised without its fence, to do a card's work. */
  private unfenced = false
  /** What the head was asked and has not answered, and when. */
  private headAskedAt = 0
  private pendingHead = ''
  /** Whether the question on the head has been put a second time already. */
  private reasked = false
  /** A turn of the head's is in flight - one we asked for and have not had the end of. */
  private headTalking = false
  private readonly headTurn = new TurnEndings()
  private readonly cardTurn = new TurnEndings()
  private headCost = 0
  private cardCost = 0
  /** The questions the card stands on, oldest first, and the one the head is deciding. */
  private readonly questions: ToolPermission[] = []
  private deciding = ''
  /** The card's turn ended while a question was still open on it. */
  private cardTurnEnded = false
  /** The card is between turns: an event from it now is a turn it started by itself. */
  private cardIdle = true
  /** The helpers the card started, and what it said at the ends of its turns while they worked. */
  private helpers = new BackgroundWork()
  private heldEndings: string[] = []
  /** What the head is judging the card on - taken back if the card goes back to work. */
  private judged: string[] = []
  /** The card ended its turn to wait for its helpers. */
  private cardWaits = false
  private cardStartedAt = 0
  private clock?: NodeJS.Timeout
  /** What a paused run goes back to. */
  private resumeTo: Phase = 'opening'
  /** An interrupt of ours (or a refusal) ended the turn under way: its end is not an answer. */
  private headInterrupted = false
  private cardInterrupted = false
  /** The head is answering the person's words, and what it carries of them. */
  private answeringPerson = false
  private personAskedAt = 0
  private carrying: number[] = []
  /** A question of the run's waits for the head to finish answering the person. */
  private deferred = false
  /** What the head passed on to a card that was paused at the time. */
  private forCardOnResume = ''
  private readonly toldImages = new Map<number, Images>()
  private carryingImages = new Map<number, Images>()
  /** The last genuine stop a stream reported: when it resets and which window. */
  private lastStop?: { resetsAt?: number; window: string }
  /** The run rests on a limit and carries on by itself at its reset. */
  private restingOnLimit = false
  private restTimer?: NodeJS.Timeout
  /** A move to another account under way: the processes are replaced once the cut turns have closed. */
  private pendingSwap?: { thenResume: boolean; timer?: NodeJS.Timeout }
  /** A resume waiting for the turns its pause cut short to close (3 s at most). */
  private resumeDue?: NodeJS.Timeout
  /** The card raised by the last swap had no conversation on the disk: it starts over rather than carrying on. */
  private cardStartsOver = false

  constructor(private readonly options: EngineOptions) {
    this.current = options.run
    this.scenario = options.run.snapshot
    this.account = options.account ?? ''
    this.env = options.launch.env
  }

  get run(): StoredRun {
    return this.current
  }

  private now(): number {
    return this.options.now?.() ?? Date.now()
  }

  // --- Starting ------------------------------------------------------------------------------------------

  begin(): void {
    const steps = plan(this.scenario).map((p) => this.blankStep(p.key, p.stageId, p.cardId, p.pass, p.title))
    this.current = { ...this.current, steps, total: steps.length, state: 'running' }
    this.head = this.openHead()
    this.setPhase('opening')
    this.watchTheClock()
    this.askHead(opening(this.scenario, this.options.launch.cwd, this.current.inputs, steps.length))
    this.changed()
  }

  private blankStep(key: string, stageId: string, cardId: string, pass: number, title: string, item?: ScenarioRunStep['item']): ScenarioRunStep {
    return {
      key,
      cardId,
      stageId,
      pass,
      title,
      state: 'waiting',
      conversationId: '',
      startedAt: 0,
      finishedAt: 0,
      slots: {},
      prompt: '',
      said: '',
      summary: '',
      nudges: [],
      verdict: '',
      verdictReason: '',
      handoff: '',
      failure: '',
      error: '',
      cost: 0,
      tokens: 0,
      ...(item ? { item } : {}),
    }
  }

  private watchTheClock(): void {
    this.clock = setInterval(() => this.tick(), this.options.tickMs ?? TICK_MS)
    this.clock.unref()
  }

  /**
   * A run that was stopped or fell over, picked up where it stood rather than started again: the head and
   * the card it was on come up over their own conversations (`--resume`), and the card is told to carry on.
   */
  carryOn(): void {
    const point = carryOnPoint(this.current)
    if (!point) return
    const now = this.now()
    const gap = this.current.finishedAt > 0 ? Math.max(0, now - this.current.finishedAt) : 0
    const cut = this.current.steps[point.at]
    const headWasFinishing = point.begun && Boolean(cut?.takeOver)
    // The time it stood finished is not time its stage worked.
    const pastTheGap = (step: ScenarioRunStep): ScenarioRunStep =>
      !cut || step.stageId !== cut.stageId || step.startedAt === 0
        ? step
        : { ...step, startedAt: step.startedAt + gap, finishedAt: step.finishedAt > 0 ? step.finishedAt + gap : 0 }
    this.current = {
      ...this.current,
      state: 'running',
      finishedAt: 0,
      failure: '',
      error: '',
      question: null,
      limit: undefined,
      answering: false,
      idle: (this.current.idle ?? 0) + gap,
      steps: this.current.steps.map((step, index) => {
        if (index < point.at) return pastTheGap(step)
        if (index === point.at && point.begun) {
          return { ...pastTheGap(step), state: 'waiting', finishedAt: 0, failure: '', error: '', said: '', verdict: '', verdictReason: '', takeOver: headWasFinishing ? step.takeOver : '' }
        }
        return this.blankStep(step.key, step.stageId, step.cardId, step.pass, step.title, step.item)
      }),
    }
    this.headCost = Math.max(0, this.current.cost - this.current.steps.reduce((sum, step) => sum + step.cost, 0))
    this.cardCost = 0
    this.unfenced = headWasFinishing
    this.tookOver = headWasFinishing
    this.head = this.openHead(this.onDisk(this.current.headConversationId) ? this.current.headConversationId : '', headWasFinishing)
    this.watchTheClock()
    this.at = point.at
    const here = this.where()
    if (headWasFinishing && here) {
      this.editStep(here.step.key, (s) => ({ ...s, state: 'running' }))
      this.setPhase('takeover')
      this.cardStartedAt = now
      this.askHead(TAKE_OVER_CARRY_ON)
    } else if (point.begun && here && here.step.conversationId) {
      const { step, card } = here
      const words = cut?.verdictReason ? `${CARD_CARRY_ON} The main thread judged it not done yet: ${cut.verdictReason}` : CARD_CARRY_ON
      this.nudges = 0
      this.cardCost = step.cost
      this.freshCardTurn()
      this.editStep(step.key, (s) => ({ ...s, state: 'running' }))
      this.card = this.openCard(step, card, step.conversationId)
      this.setPhase('card')
      this.cardStartedAt = now
      this.sendCard(words)
    } else if (point.begun) {
      this.beginStep()
    } else if (this.at === 0) {
      this.setPhase('opening')
      this.askHead(opening(this.scenario, this.options.launch.cwd, this.current.inputs, this.current.steps.length))
    } else {
      this.at -= 1
      this.nextStep()
    }
    this.changed()
  }

  private onDisk(conversation: string): boolean {
    return Boolean(conversation) && transcriptFile(this.options.launch.cwd, conversation) !== undefined
  }

  private openHead(resume = '', takingOver = false): Session {
    const session: Session = new Session(
      this.options.launch,
      this.env,
      {
        model: this.scenario.head.model || this.options.launch.defaultModel,
        effort: this.scenario.head.effort || this.options.launch.defaultEffort,
        // The head asks before anything; its fence answers (see onHeadPermission). Finishing a card, it has the cards' trust.
        mode: takingOver ? this.scenario.head.permissionMode || 'default' : 'default',
        briefing: takingOver ? TAKE_OVER_BRIEFING : HEAD_BRIEFING,
        resume,
      },
      {
        onEvent: (event) => this.head === session && this.onHeadEvent(event),
        onPermission: (request) => this.head === session && this.onHeadPermission(session, request),
        onWithdrawn: () => {},
        onConversation: (id) => {
          if (this.head !== session) return
          this.current = { ...this.current, headConversationId: id }
          this.options.noteConversation(id)
          this.changed()
        },
        onExit: () => this.head === session && this.crashed(true),
      },
    )
    return session
  }

  private openCard(step: ScenarioRunStep, definition: ScenarioCard, resume = ''): Session {
    this.helpers = new BackgroundWork()
    this.cardIdle = true
    const session: Session = new Session(
      this.options.launch,
      this.env,
      {
        model: definition.model || this.scenario.head.model || this.options.launch.defaultModel,
        effort: definition.effort || this.scenario.head.effort || this.options.launch.defaultEffort,
        mode: definition.permissionMode || this.scenario.head.permissionMode,
        briefing: cardBriefing(step.item?.again ?? ''),
        resume,
      },
      {
        onEvent: (event) => this.card === session && this.onCardEvent(step.key, event),
        onPermission: (request) => this.card === session && this.onCardQuestion(request),
        onWithdrawn: (requestId) => this.card === session && this.onQuestionWithdrawn(requestId),
        onConversation: (id) => {
          if (this.card !== session) return
          this.editStep(step.key, (s) => ({ ...s, conversationId: id }))
          this.options.noteConversation(id)
          this.changed()
        },
        onExit: () => this.card === session && this.crashed(false),
      },
    )
    return session
  }

  private sendCard(text: string): void {
    this.cardIdle = false
    this.card?.send(text)
  }

  // --- What the processes say ------------------------------------------------------------------------------

  private spend(spent: { total?: number; tokens: number }, before: number): number {
    return spent.total === undefined ? 0 : spent.total < before ? spent.total : spent.total - before
  }

  private onHeadEvent(event: Event): void {
    if (this.noticeLimit(event, true)) return
    this.headTurn.read(event)
    const spent = spentIn(event)
    if (spent) {
      const cost = this.spend(spent, this.headCost)
      if (spent.total !== undefined) this.headCost = spent.total
      this.current = { ...this.current, cost: this.current.cost + cost, tokens: this.current.tokens + spent.tokens }
    }
    const piece = livePiece(event)
    const step = this.current.steps[this.at]
    if (piece !== undefined && this.phase === 'takeover' && step) {
      this.editStep(step.key, (s) => ({ ...s, said: addLive(s.said, piece, SAID_CHARS) }))
      this.changed()
    }
    if (event.type !== 'result') return
    if (this.headInterrupted) {
      // The end of a turn our pause or a refusal cut short: the question is put again later.
      this.headInterrupted = false
      this.headTalking = false
      this.headTurn.clear()
      this.trySwap()
      return this.tryResume()
    }
    if (event.is_error === true && this.phase !== 'over') {
      const failure = this.current.headConversationId ? 'refused' : 'noHead'
      return this.end('failed', failure, typeof event.result === 'string' ? event.result : 'the main thread failed')
    }
    this.closeHeadTurn()
  }

  private onCardEvent(key: string, event: Event): void {
    this.helpers.read(event, this.now())
    if (this.noticeLimit(event, false)) return
    if (this.cardIdle && (event.type === 'assistant' || event.type === 'stream_event')) {
      this.cardIdle = false
      this.onCardTurnStarted()
    }
    this.cardTurn.read(event)
    const spent = spentIn(event)
    if (spent) {
      const cost = this.spend(spent, this.cardCost)
      if (spent.total !== undefined) this.cardCost = spent.total
      this.current = { ...this.current, cost: this.current.cost + cost, tokens: this.current.tokens + spent.tokens }
      this.editStep(key, (s) => ({ ...s, cost: s.cost + cost, tokens: s.tokens + spent.tokens }))
    }
    const piece = livePiece(event)
    if (piece !== undefined && this.phase === 'card') {
      this.editStep(key, (s) => ({ ...s, said: addLive(s.said, piece, SAID_CHARS) }))
      this.changed()
    }
    if (event.type !== 'result') return
    this.cardIdle = true
    if (this.cardInterrupted) {
      this.cardInterrupted = false
      this.cardTurn.clear()
      this.trySwap()
      return this.tryResume()
    }
    this.closeCardTurn()
  }

  // --- The head ----------------------------------------------------------------------------------------------

  private askHead(text: string): void {
    this.reasked = false
    this.askAgain(text)
  }

  /** Put a question to the head - after what the person wrote meanwhile, if anything. */
  private askAgain(text: string): void {
    this.pendingHead = text
    if (this.answeringPerson) {
      this.deferred = true
      this.headAskedAt = 0
      return
    }
    this.deferred = false
    const session = this.head
    if (!session) return
    this.headAskedAt = this.now()
    this.headTurn.clear()
    const told = this.waitingNotes()
    let said = text
    let images: Images = []
    if (told.length > 0) {
      this.markDelivered(told)
      said = withTold(told.map((note) => note.text), text)
      images = told.flatMap((note) => this.toldImages.get(note.at) ?? [])
      for (const note of told) this.toldImages.delete(note.at)
    }
    this.headTalking = true
    session.send(said, images)
  }

  private closeHeadTurn(): void {
    this.headTalking = false
    if (this.answeringPerson) return this.heardBack()
    if (this.phase !== 'takeover' && !HEAD_PHASES.includes(this.phase)) return this.deliverTold()
    const reply = readEndings(this.headTurn.last)
    if (reply.words) this.note(reply.words, this.aboutKey())
    const body = reply.body
    if (!body) {
      // One allowance per question: a head that twice answers without an object has nothing to act on.
      if (this.reasked) return this.end('failed', 'noVerdict', 'the head never answered with an object')
      this.reasked = true
      this.askAgain(NO_OBJECT)
      return
    }
    this.headAskedAt = 0
    this.pendingHead = ''
    switch (this.phase) {
      case 'opening':
        this.beginStep()
        break
      case 'list':
        this.takeList(body)
        break
      case 'slots':
        this.startCard(body)
        break
      case 'question':
        this.answerCardQuestion(body)
        break
      case 'verdict':
        this.takeVerdict(body)
        break
      case 'again':
        this.takeAnotherPass(body)
        break
      case 'takeover':
        this.takeOverVerdict(body)
        break
    }
    this.changed()
    this.deliverTold()
  }

  /** The head may read the project and never change it - unless it is finishing a card, with the cards' trust. */
  private onHeadPermission(session: Session, request: ToolPermission): void {
    const verdict = this.unfenced ? takeOverAnswer(this.scenario.head.onQuestion, request) : judge(request)
    session.answer(request.requestId, verdict.ok, verdict.why, request.input)
  }

  private stamp(): number {
    const last = this.current.notes.reduce((max, note) => Math.max(max, note.at), 0)
    return Math.max(this.now(), last + 1)
  }

  private note(text: string, stepKey: string, relayedWords = ''): void {
    this.current = {
      ...this.current,
      notes: [...this.current.notes, { at: this.stamp(), stepKey, text: shorten(text, NOTE_CHARS), ...(relayedWords ? { relayed: shorten(relayedWords, NOTE_CHARS) } : {}) }],
    }
  }

  private noteMove(move: Move): void {
    const stored: ScenarioRunMove = { ...move, window: move.window ?? '', until: move.until ?? 0 }
    this.current = { ...this.current, notes: [...this.current.notes, { at: this.stamp(), stepKey: this.aboutKey(), text: moveInEnglish(move), who: 'panel', move: stored }] }
  }

  /** Where the head's words are filed: the run's head, a stage's list, or the card on the board. */
  private aboutKey(): string {
    const standing = this.phase === 'paused' ? this.resumeTo : this.phase
    const step = this.current.steps[this.at]
    if (standing === 'opening') return ''
    if (standing === 'list') return step ? listKey(step.stageId) : ''
    return step?.key ?? ''
  }

  // --- The person's words to the head ----------------------------------------------------------------------

  /** The person wrote to the head (`scenarioTell`): given at once when it is free, else with its next question. */
  tell(text: string, images: Images = [], tokens?: unknown): boolean {
    if (this.phase === 'over') return false
    const words = text.trim()
    if (!words && images.length === 0) return false
    const at = this.stamp()
    if (images.length > 0) this.toldImages.set(at, images)
    const shown = this.shown(tokens)
    this.current = {
      ...this.current,
      notes: [...this.current.notes, { at, stepKey: this.aboutKey(), text: shorten(words, TOLD_CHARS), who: 'person', ...(shown !== undefined ? { tokens: shown } : {}) }],
    }
    this.deliverTold()
    this.changed()
    return true
  }

  /** The tokens of the field as the timeline draws them: the bytes of pasted pictures taken out. */
  private shown(tokens: unknown): unknown {
    if (!Array.isArray(tokens)) return undefined
    return (tokens as unknown[]).map((token) => {
      if (!token || typeof token !== 'object') return token
      const one = token as Record<string, unknown>
      if (!one.chip || typeof one.chip !== 'object') return one
      const chip = { ...(one.chip as Record<string, unknown>) }
      delete chip.data
      return { ...one, chip }
    })
  }

  private waitingNotes(): StoredRun['notes'] {
    return this.current.notes.filter((note) => note.who === 'person' && !note.deliveredAt).sort((a, b) => a.at - b.at)
  }

  private markDelivered(told: StoredRun['notes']): void {
    const stamps = new Set(told.map((note) => note.at))
    const now = this.now()
    this.current = { ...this.current, notes: this.current.notes.map((note) => (note.who === 'person' && stamps.has(note.at) ? { ...note, deliveredAt: now } : note)) }
  }

  private markUndelivered(stamps: number[]): void {
    const wanted = new Set(stamps)
    this.current = { ...this.current, notes: this.current.notes.map((note) => (note.who === 'person' && wanted.has(note.at) ? { ...note, deliveredAt: 0 } : note)) }
  }

  private takeImages(told: StoredRun['notes']): Map<number, Images> {
    const images = new Map<number, Images>()
    for (const note of told) {
      const one = this.toldImages.get(note.at)
      if (one) images.set(note.at, one)
      this.toldImages.delete(note.at)
    }
    return images
  }

  private deliverTold(): void {
    if (this.phase === 'over' || this.restingOnLimit || this.pendingSwap) return
    const told = this.waitingNotes()
    const session = this.head
    if (told.length === 0 || !session || this.answeringPerson) return
    if (this.phase === 'takeover' && this.headTalking) {
      this.markDelivered(told)
      session.send(toldMidWork(told.map((note) => note.text)), [...this.takeImages(told).values()].flat())
      return this.changed()
    }
    if (this.headTalking || !WAITING_PHASES.includes(this.phase)) return
    const images = this.takeImages(told)
    this.markDelivered(told)
    this.current = { ...this.current, answering: true }
    this.carrying = told.map((note) => note.at)
    this.carryingImages = images
    this.answeringPerson = true
    this.personAskedAt = this.now()
    this.headTurn.clear()
    this.headTalking = true
    session.send(toldRequest(told.map((note) => note.text), this.situation(), this.canPassOn()), [...images.values()].flat())
    this.changed()
  }

  private heardBack(): void {
    this.answeringPerson = false
    this.personAskedAt = 0
    this.carrying = []
    this.carryingImages = new Map()
    const reply = readEndings(this.headTurn.last)
    const words = reply.body ? answerText(reply.body, 'toCard').trim() : ''
    const passed = words ? this.passOn(words) : ''
    if (reply.words || passed) this.note(reply.words, this.aboutKey(), passed)
    this.current = { ...this.current, answering: false }
    if (this.deferred && (HEAD_PHASES.includes(this.phase) || this.phase === 'takeover') && this.pendingHead) this.askAgain(this.pendingHead)
    else {
      if (this.phase !== 'paused') this.deferred = false
      this.deliverTold()
    }
    this.changed()
  }

  /** The head's words for the card: said into it now, or when the run resumes. */
  private passOn(words: string): string {
    if (!this.card) return ''
    const text = relayed(words)
    if (CARD_PHASES.includes(this.phase)) {
      this.card.send(text)
      return words
    }
    if (this.phase === 'paused' && CARD_PHASES.includes(this.resumeTo)) {
      this.forCardOnResume = [this.forCardOnResume, text].filter(Boolean).join('\n\n')
      return words
    }
    return ''
  }

  private canPassOn(): boolean {
    return this.card !== undefined && (CARD_PHASES.includes(this.phase) || (this.phase === 'paused' && CARD_PHASES.includes(this.resumeTo)))
  }

  /** Where the run stands, for the head answering the person. */
  private situation(): string {
    const step = this.current.steps[this.at]
    const named = step ? `card ${this.at + 1} of ${this.current.total}, "${step.title.trim() || 'Untitled'}"` : undefined
    const standing = this.phase === 'paused' ? this.resumeTo : this.phase
    let where: string | undefined
    if (standing === 'opening') where = 'The run has only just begun: no card has been handed to you yet.'
    else if (standing === 'list' && step) {
      const title = this.scenario.stages.find((s) => s.id === step.stageId)?.title.trim() || 'Untitled'
      where = `The run is going: the stage "${title}" has begun, and you are being asked for its list.`
    } else if (standing === 'card' && named) where = `The run is going: ${named} is at work right now.`
    else if (standing === 'blocked' && named) where = `The run is going: ${named} has stopped on a question, and it waits for the person to answer it.`
    else if (standing === 'takeover' && named) where = `You were finishing ${named} yourself.`
    else if (named) where = `The run is going: it stands at ${named}.`
    const said = where ?? 'The run is going.'
    return this.phase === 'paused'
      ? `${said} The person has paused the run: nothing is working until they resume it, and nothing about a card is asked of you meanwhile.`
      : said
  }

  // --- The walk ----------------------------------------------------------------------------------------------

  private where(): { step: ScenarioRunStep; stage: ScenarioStage; card: ScenarioCard } | undefined {
    const step = this.current.steps[this.at]
    const stage = step ? this.scenario.stages.find((s) => s.id === step.stageId) : undefined
    const card = stage?.cards.find((c) => c.id === step?.cardId)
    return step && stage && card ? { step, stage, card } : undefined
  }

  /** The item of a pass over a list, written into its cards' prompts by the panel. */
  private itemSlot(stage: ScenarioStage, step: ScenarioRunStep): Record<string, string> {
    return stage.each && step.item ? { [stage.each.name]: step.item.value } : {}
  }

  private beginStep(): void {
    if (!this.current.steps[this.at]) return this.end('done', '', '')
    const here = this.where()
    if (!here) return this.end('failed', 'crashed', 'a step of this run points at a card that is not in it')
    const { step, stage, card } = here
    if (stage.each && !step.item) return this.askForList(stage, step)
    this.nudges = 0
    this.tookOver = false
    this.freshCardTurn()
    this.cardCost = 0
    this.editStep(step.key, (s) => ({ ...s, state: 'judging', startedAt: this.now(), title: card.title || s.title }))
    this.setPhase('slots')
    this.askHead(
      handover({
        stage,
        card,
        index: this.at + 1,
        total: this.current.total,
        pass: step.pass,
        passes: passesOf(stage),
        prompt: fillSlots(fillInputs(card.prompt, this.current.inputs), this.itemSlot(stage, step)),
        retries: this.scenario.head.retries,
        handsOver: this.scenario.head.onGiveUp === 'head',
        item: step.item,
      }),
    )
    this.changed()
  }

  private askForList(stage: ScenarioStage, step: ScenarioRunStep): void {
    const each = stage.each!
    this.editStep(step.key, (s) => ({ ...s, state: 'judging', startedAt: this.now() }))
    this.setPhase('list')
    this.askHead(
      listRequest(
        stage,
        { name: each.name, description: fillInputs(each.description, this.current.inputs) },
        this.scenario.stages.findIndex((s) => s.id === stage.id) + 1,
        this.scenario.stages.length,
        stage.cards.map((card) => ({ card, prompt: fillInputs(card.prompt, this.current.inputs) })),
      ),
    )
    this.changed()
  }

  private takeList(body: Record<string, unknown>): void {
    const here = this.where()
    if (!here) return
    const named = `the stage "${here.stage.title.trim() || 'Untitled'}"`
    const reading = readList(body)
    if (reading.kind === 'tooLong') return this.failOnList('longList', `the list of ${named} has ${reading.count} items, and a stage takes at most 50`)
    if (reading.kind === 'unusable') return this.askForListAgain(named, `Item ${reading.places.join(', ')} of the list had no value to write into the prompts.`)
    if (reading.kind === 'missing') return this.askForListAgain(named, 'No list came back.')
    const steps = expand(this.current.steps, here.stage, reading.items, this.now())
    this.current = { ...this.current, steps, total: steps.length }
    if (reading.items.length === 0) this.at = afterPass(steps, this.at)
    this.beginStep()
  }

  private failOnList(failure: string, error: string): void {
    const step = this.current.steps[this.at]
    if (step) this.editStep(step.key, (s) => ({ ...s, failure }))
    this.end('failed', failure, error)
  }

  private askForListAgain(named: string, what: string): void {
    if (this.reasked) return this.failOnList('noVerdict', `the head would not give the list of ${named}`)
    this.reasked = true
    this.askAgain(`${what} Answer again with the whole \`items\` list, every item an object with a \`value\` to write into the prompts and a \`label\` for the screen.`)
  }

  private startCard(body: Record<string, unknown>): void {
    const here = this.where()
    if (!here) return
    const { step, stage, card } = here
    const given = body.slots && typeof body.slots === 'object' && !Array.isArray(body.slots) ? (body.slots as Record<string, unknown>) : {}
    const wanted = slotsToFill(stage, card).map((slot) => slot.name)
    const filled = Object.fromEntries(wanted.map((name) => [name, answerText(given, name)]))
    const missing = wanted.filter((name) => !filled[name]?.trim())
    if (missing.length > 0) {
      if (this.reasked) return this.end('failed', 'noVerdict', `the head would not fill: ${missing.join(', ')}`)
      this.reasked = true
      this.askAgain(`No value came back for: ${missing.join(', ')}. Every slot has to be filled before the card can start. Answer again with the whole \`slots\` object.`)
      return
    }
    const slots = { ...this.itemSlot(stage, step), ...filled }
    const prompt = fillSlots(fillInputs(card.prompt, this.current.inputs), slots)
    this.editStep(step.key, (s) => ({ ...s, slots, prompt, state: 'running', said: '' }))
    this.card = this.openCard(step, card)
    this.setPhase('card')
    this.cardStartedAt = this.now()
    this.sendCard(prompt)
  }

  private freshCardTurn(): void {
    this.cardTurn.clear()
    this.heldEndings = []
    this.judged = []
    this.cardWaits = false
    this.cardTurnEnded = false
  }

  private closeCardTurn(): void {
    if (this.phase === 'over') return
    if (this.phase === 'question' || this.phase === 'blocked') {
      this.cardTurnEnded = true
      this.holdWhileHelpersWork()
      return
    }
    if (this.phase === 'paused') {
      if (this.resumeTo === 'question' || this.resumeTo === 'blocked') {
        this.cardTurnEnded = true
        this.holdWhileHelpersWork()
      }
      return
    }
    if (this.phase === 'card') this.turnOver()
  }

  /** A turn that ended with helpers still at work is not the card's answer: their reports start its next turn. */
  private holdWhileHelpersWork(): boolean {
    if (!this.helpers.busy(this.now())) return false
    this.heldEndings.push(...this.cardTurn.last)
    this.cardTurn.clear()
    return true
  }

  private turnOver(): void {
    if (!this.holdWhileHelpersWork()) return this.judgeTheCard()
    this.cardTurnEnded = false
    this.cardWaits = true
    if (this.phase === 'card') return
    this.setPhase('card')
    this.current = { ...this.current, state: 'running' }
    const step = this.current.steps[this.at]
    if (step) this.editStep(step.key, (s) => ({ ...s, state: 'running' }))
  }

  /** The card began a turn by itself - a helper reported back, or it went on while being judged. */
  private onCardTurnStarted(): void {
    if (this.phase === 'card') {
      this.cardWaits = false
      return
    }
    if (this.phase === 'verdict') {
      if (this.answeringPerson) this.deferred = false
      else if (this.headTalking) {
        this.headInterrupted = true
        this.head?.process.interrupt()
      }
      this.pendingHead = ''
      this.headAskedAt = 0
      this.heldEndings.push(...this.judged)
      this.judged = []
      this.cardTurn.clear()
      this.setPhase('card')
      const step = this.current.steps[this.at]
      if (step) this.editStep(step.key, (s) => ({ ...s, state: 'running' }))
      return this.changed()
    }
    if (this.phase === 'question' || this.phase === 'blocked') return this.cardIsBack()
    if (this.phase === 'paused' && (this.resumeTo === 'card' || this.resumeTo === 'verdict')) {
      this.cardInterrupted = true
      this.card?.process.interrupt()
      if (this.resumeTo === 'verdict') {
        this.pendingHead = ''
        this.headAskedAt = 0
        this.deferred = false
      }
      this.resumeTo = 'card'
    }
  }

  private cardIsBack(): void {
    if (!this.cardTurnEnded) return
    this.cardTurnEnded = false
    this.heldEndings.push(...this.cardTurn.last)
    this.cardTurn.clear()
  }

  private judgeTheCard(overdue = false): void {
    const here = this.where()
    if (!here) return
    const { step, card } = here
    this.cardTurnEnded = false
    this.cardWaits = false
    const waited = this.heldEndings.length > 0
    const endings = [...this.heldEndings, ...this.cardTurn.last]
    this.heldEndings = []
    this.judged = endings
    const answer = endings.join('\n\n')
    this.editStep(step.key, (s) => ({ ...s, state: 'judging', said: '', summary: shorten(answer, SUMMARY_CHARS) }))
    this.setPhase('verdict')
    this.askHead(
      verdictRequest({
        card,
        endings,
        ok: answer.trim() !== '',
        nudgesLeft: Math.max(0, this.scenario.head.retries - this.nudges),
        handsOver: this.canTakeOver(false),
        waited,
        overdue,
        putOff: canPutOff(step),
      }),
    )
    this.changed()
  }

  private takeVerdict(body: Record<string, unknown>): void {
    const step = this.current.steps[this.at]
    if (!step) return
    const retry = answerText(body, 'retry')
    const reason = answerText(body, 'reason')
    const later = answerText(body, 'later')
    if (retry.trim() && this.nudges < this.scenario.head.retries) {
      this.nudges += 1
      this.editStep(step.key, (s) => ({ ...s, state: 'running', nudges: [...s.nudges, retry], said: '' }))
      this.setPhase('card')
      this.cardStartedAt = this.now()
      this.freshCardTurn()
      this.sendCard(retry)
      return
    }
    if (later.trim()) {
      if (canPutOff(step)) return this.putOff(step, later, body)
      if (!this.reasked) {
        this.reasked = true
        this.askAgain('This card cannot be put off: only the first go at an item of a list can. Answer with `{"done": true}` or `{"done": false}`, and a `reason`.')
        return
      }
    }
    const done = answerFlag(body, 'done') ?? (!retry.trim() && !later.trim())
    if (!done && this.canTakeOver(answerFlag(body, 'stop') ?? false)) return this.takeOver(step, reason || 'the main thread judged it not done', undefined)
    this.closeCard()
    const outOfGoes = this.nudges >= this.scenario.head.retries && this.scenario.head.retries > 0
    this.editStep(step.key, (s) => ({
      ...s,
      state: done ? 'done' : 'failed',
      verdict: done ? 'done' : 'undone',
      verdictReason: reason,
      handoff: answerText(body, 'handoff'),
      finishedAt: this.now(),
      failure: done ? '' : outOfGoes ? 'retries' : 'undone',
      error: done ? '' : reason,
    }))
    if (!done) {
      const failed = this.current.steps[this.at]
      return this.end('failed', failed.failure, `${failed.title}: ${reason || 'not done'}`)
    }
    this.nextStep()
  }

  /** An item put off to a second go after the rest of the list: the run goes on meanwhile. */
  private putOff(step: ScenarioRunStep, reason: string, body: Record<string, unknown>): void {
    this.closeCard()
    const now = this.now()
    this.editStep(step.key, (s) => ({ ...s, state: 'done', verdict: 'later', verdictReason: reason, handoff: answerText(body, 'handoff'), finishedAt: now }))
    const steps = putOff(this.current.steps, this.at, shorten(reason, AGAIN_CHARS), now)
    this.current = { ...this.current, steps, total: steps.length }
    this.at = afterPass(steps, this.at)
    this.beginStep()
  }

  private nextStep(): void {
    const finished = this.current.steps[this.at]
    if (!finished) return this.end('done', '', '')
    const next = this.current.steps[this.at + 1]
    const stage = this.scenario.stages.find((s) => s.id === finished.stageId)
    const passEnded = !next || next.stageId !== finished.stageId || next.pass !== finished.pass
    const moreToCome = next !== undefined && next.stageId === finished.stageId && next.pass > finished.pass
    if (stage && stage.untilDone && !stage.each && passEnded && moreToCome) {
      this.setPhase('again')
      this.askHead(anotherPassRequest(stage, finished.pass, passesOf(stage)))
      return
    }
    this.at += 1
    if (this.at >= this.current.steps.length) return this.end('done', '', '')
    this.beginStep()
  }

  private takeAnotherPass(body: Record<string, unknown>): void {
    const here = this.current.steps[this.at]
    if (!here) return this.end('done', '', '')
    if (answerFlag(body, 'again') === true) {
      this.at += 1
      if (this.at >= this.current.steps.length) return this.end('done', '', '')
      return this.beginStep()
    }
    // Not worth another pass: the rest of the stage is skipped, and the run goes on past it.
    let index = this.at + 1
    while (index < this.current.steps.length && this.current.steps[index].stageId === here.stageId) {
      const key = this.current.steps[index].key
      this.editStep(key, (s) => ({ ...s, state: 'skipped', finishedAt: this.now() }))
      index += 1
    }
    this.at = index
    if (this.at >= this.current.steps.length) return this.end('done', '', '')
    this.beginStep()
  }

  // --- The head finishing a card ---------------------------------------------------------------------------

  private canTakeOver(stopAsked: boolean): boolean {
    return this.scenario.head.onGiveUp === 'head' && !this.tookOver && !stopAsked && Boolean(this.current.headConversationId)
  }

  /** A card its session could not finish goes to the head, raised again without its fence, with the cards' trust. */
  private takeOver(step: ScenarioRunStep, why: string, said: string | undefined): void {
    const here = this.where()
    if (!here) return this.end('failed', 'crashed', 'a step of this run points at a card that is not in it')
    this.tookOver = true
    this.closeCard()
    this.questions.length = 0
    this.deciding = ''
    this.cardTurnEnded = false
    this.current = { ...this.current, state: 'running', question: null }
    this.editStep(step.key, (s) => ({ ...s, state: 'running', takeOver: shorten(why, TAKE_OVER_CHARS), said: '', verdict: '', verdictReason: '' }))
    this.raiseHead(true)
    this.setPhase('takeover')
    this.cardStartedAt = this.now()
    this.askHead(
      takeOverRequest(
        here.card,
        step.prompt || fillInputs(here.card.prompt, this.current.inputs),
        why,
        said === undefined ? undefined : shorten(said, SUMMARY_CHARS),
        step.conversationId ? transcriptFile(this.options.launch.cwd, step.conversationId) : undefined,
      ),
    )
    this.changed()
  }

  private takeOverVerdict(body: Record<string, unknown>): void {
    const step = this.current.steps[this.at]
    if (!step) return
    const done = answerFlag(body, 'done') ?? false
    const reason = answerText(body, 'reason')
    this.editStep(step.key, (s) => ({
      ...s,
      state: done ? 'done' : 'failed',
      verdict: done ? 'done' : 'undone',
      verdictReason: reason,
      handoff: answerText(body, 'handoff'),
      finishedAt: this.now(),
      failure: done ? '' : 'headGaveUp',
      error: done ? '' : reason,
      said: '',
    }))
    if (!done) return this.end('failed', 'headGaveUp', `${step.title}: ${reason || 'not done'}`)
    this.raiseHead(false)
    this.nextStep()
  }

  /** The head raised again over its conversation, fenced or not: a live process cannot change its trust. */
  private raiseHead(takingOver: boolean): void {
    this.head?.stop()
    this.unfenced = takingOver
    this.head = this.openHead(this.onDisk(this.current.headConversationId) ? this.current.headConversationId : '', takingOver)
    if (this.answeringPerson) {
      // The person's words that turn carried wait again: the process that was answering them is gone.
      this.markUndelivered(this.carrying)
      for (const [at, images] of this.carryingImages) this.toldImages.set(at, images)
      this.current = { ...this.current, answering: false }
      this.answeringPerson = false
      this.personAskedAt = 0
      this.carrying = []
      this.carryingImages = new Map()
    }
    this.headTalking = false
    this.deferred = false
  }

  // --- A card's questions --------------------------------------------------------------------------------

  private onCardQuestion(request: ToolPermission): void {
    if (this.phase === 'over' || this.phase === 'takeover') return
    const step = this.current.steps[this.at]
    if (!step) return
    this.questions.push(request)
    // Paused: the question waits, and is put when the run resumes.
    if (this.phase === 'paused') return
    this.editStep(step.key, (s) => ({ ...s, state: 'asking' }))
    if (this.questions.length > 1) return this.changed()
    this.putQuestion(step, request)
  }

  private putQuestion(step: ScenarioRunStep, request: ToolPermission): void {
    if (this.scenario.head.onQuestion === 'stop') {
      this.setPhase('blocked')
      this.current = { ...this.current, state: 'blocked' }
      this.standOn(step, request)
      this.options.notify?.(`${step.title}: ${questionTitle(request) || request.toolName}`)
      this.changed()
      return
    }
    this.deciding = request.requestId
    this.setPhase('question')
    this.askHead(questionRequest(questionTitle(request), request.toolName, shorten(JSON.stringify(request.input), DETAIL_CHARS), questionOptions(request)))
    this.changed()
  }

  private standOn(step: ScenarioRunStep, request: ToolPermission): void {
    this.editStep(step.key, (s) => ({ ...s, state: 'asking' }))
    this.current = {
      ...this.current,
      question: {
        stepKey: step.key,
        title: questionTitle(request),
        tool: request.toolName,
        detail: shorten(JSON.stringify(request.input), DETAIL_CHARS),
        options: questionOptions(request),
        askedAt: this.now(),
      },
    }
  }

  /** The question is answered: the next one in line, the turn that ended meanwhile, or back to work. */
  private afterQuestion(): void {
    const step = this.current.steps[this.at]
    if (this.cardTurnEnded) {
      this.questions.length = 0
      this.deciding = ''
      this.current = { ...this.current, state: 'running', question: null }
      this.setPhase('card')
      this.turnOver()
      return
    }
    const next = this.questions[0]
    if (next && step) return this.putQuestion(step, next)
    this.setPhase('card')
    this.current = { ...this.current, state: 'running', question: null }
    if (step) this.editStep(step.key, (s) => ({ ...s, state: 'running' }))
  }

  private onQuestionWithdrawn(requestId: string): void {
    const index = this.questions.findIndex((q) => q.requestId === requestId)
    if (index < 0) return
    const wasFirst = index === 0
    this.questions.splice(index, 1)
    if (!wasFirst) return
    if (this.deciding === requestId) this.deciding = ''
    if (this.phase === 'paused') {
      if (this.resumeTo !== 'blocked' && this.resumeTo !== 'question') return
      const next = this.questions[0]
      const step = this.current.steps[this.at]
      if (!next) this.resumeTo = 'card'
      else if (this.resumeTo === 'blocked' && step) this.standOn(step, next)
      return this.changed()
    }
    // The head's answer to it, when it comes, finds nothing to answer and moves on.
    if (this.phase !== 'blocked') return
    this.afterQuestion()
    this.changed()
  }

  private answerCardQuestion(body: Record<string, unknown>): void {
    const request = this.questions[0]
    if (!request || request.requestId !== this.deciding) return this.afterQuestion()
    this.questions.shift()
    this.deciding = ''
    this.afterQuestion()
    this.writeAnswer(request, answerFlag(body, 'allow') ?? false, answerText(body, 'answer'))
  }

  /** The person's answer to a question the run stood on (`scenarioAnswer`) - also while it is paused there. */
  answer(allowed: boolean, text: string): void {
    if (this.phase === 'paused' && this.resumeTo === 'blocked') {
      const request = this.questions.shift()
      if (!request) return
      this.current = { ...this.current, question: null }
      this.writeAnswer(request, allowed, text)
      const next = this.questions[0]
      const step = this.current.steps[this.at]
      if (next && step) this.standOn(step, next)
      else this.resumeTo = 'card'
      this.changed()
      return
    }
    if (this.phase !== 'blocked') return
    const request = this.questions.shift()
    if (!request) return
    this.current = { ...this.current, question: null }
    this.writeAnswer(request, allowed, text)
    this.afterQuestion()
    this.changed()
  }

  private writeAnswer(request: ToolPermission, allowed: boolean, text: string): void {
    const extra = questionAnswers(request, text)
    this.card?.answer(request.requestId, allowed || extra !== undefined, text, { ...request.input, ...(extra ?? {}) })
  }

  // --- Pausing ----------------------------------------------------------------------------------------------

  /**
   * A full stop in which nothing dies: the turn under way is cut short as Escape does it, the processes stay
   * up and remember everything, and the run's clock stops. Pressed while the run rests on a limit, it stops
   * the rest from carrying on by itself.
   */
  pause(): void {
    if (this.phase === 'over') return
    if (this.phase === 'paused') {
      if (this.restingOnLimit) this.stopResting()
      if (this.pendingSwap) this.pendingSwap.thenResume = false
      this.dropResumeDue()
      return this.changed()
    }
    this.halt()
    this.changed()
    this.deliverTold()
  }

  /** The turns under way are cut short, then the run stands still. */
  private halt(): void {
    if ((HEAD_PHASES.includes(this.phase) || this.phase === 'takeover') && this.headTalking && !this.answeringPerson) {
      this.headInterrupted = true
      this.head?.process.interrupt()
    }
    if (this.phase === 'card' && !this.cardIdle) {
      this.cardInterrupted = true
      this.card?.process.interrupt()
    }
    this.standStill()
  }

  private standStill(): void {
    this.resumeTo = this.phase
    this.setPhase('paused')
    this.current = {
      ...this.current,
      state: 'paused',
      steps: this.current.steps.map((step) => (stepOver(step.state) || step.state === 'waiting' ? step : { ...step, state: 'paused' })),
    }
  }

  /** Back to what it was doing: the head is asked again what it was asked, a card is told to carry on. */
  resume(): void {
    if (this.phase !== 'paused') return
    if (this.pendingSwap) {
      this.pendingSwap.thenResume = true
      return
    }
    this.stopResting()
    if (!this.headInterrupted && !this.cardInterrupted) return this.carryOnFromPause()
    if (this.resumeDue) return
    this.resumeDue = setTimeout(() => this.carryOnFromPause(), RESUME_GRACE_MS)
    this.resumeDue.unref()
  }

  private tryResume(): void {
    if (this.resumeDue && !this.headInterrupted && !this.cardInterrupted) this.carryOnFromPause()
  }

  private dropResumeDue(): void {
    if (this.resumeDue) clearTimeout(this.resumeDue)
    this.resumeDue = undefined
  }

  private carryOnFromPause(): void {
    this.dropResumeDue()
    if (this.phase !== 'paused') return
    // A turn cut short that never said so is not waited for any more.
    this.headInterrupted = false
    this.cardInterrupted = false
    const step = this.current.steps[this.at]
    const waiting = this.resumeTo === 'card' ? this.questions[0] : undefined
    if (waiting && step) {
      this.current = { ...this.current, state: 'running' }
      this.editStep(step.key, (s) => ({ ...s, state: 'asking' }))
      this.putQuestion(step, waiting)
      this.flushForCard()
      this.deliverTold()
      return this.changed()
    }
    const back = this.resumeTo
    this.setPhase(back)
    this.current = { ...this.current, state: back === 'blocked' ? 'blocked' : 'running' }
    if (back === 'card' && step) {
      this.editStep(step.key, (s) => ({ ...s, state: 'running' }))
      this.cardStartedAt = this.now()
      this.freshCardTurn()
      const words = this.cardStartsOver ? step.prompt || CARD_CARRY_ON : CARD_CARRY_ON
      this.cardStartsOver = false
      this.sendCard([words, this.forCardOnResume].filter(Boolean).join('\n\n'))
      this.forCardOnResume = ''
    } else if (back === 'blocked' && step) {
      this.editStep(step.key, (s) => ({ ...s, state: 'asking' }))
    } else if (back === 'takeover' && step) {
      this.editStep(step.key, (s) => ({ ...s, state: 'running' }))
      this.cardStartedAt = this.now()
      this.askAgain(TAKE_OVER_CARRY_ON)
    } else if (HEAD_PHASES.includes(back)) {
      if (step && back !== 'opening') this.editStep(step.key, (s) => ({ ...s, state: 'judging' }))
      this.askAgain(this.pendingHead || CARRY_ON)
    }
    this.flushForCard()
    this.changed()
    this.deliverTold()
  }

  private flushForCard(): void {
    if (this.forCardOnResume && CARD_PHASES.includes(this.phase) && this.card) {
      this.card.send(this.forCardOnResume)
      this.forCardOnResume = ''
    }
  }

  // --- Limits and accounts --------------------------------------------------------------------------------

  /**
   * What a stream says about limits: the window and its reset come first (`rate_limit_event`), the refusal
   * after - the conversation's own answer under the CLI's word. Returns whether the event was a refusal.
   */
  private noticeLimit(event: Event, isHead: boolean): boolean {
    if (event.type === 'rate_limit_event') {
      const info = event.rate_limit_info as Record<string, unknown> | undefined
      const refused = typeof info?.status === 'string' && info.status.toLowerCase() === 'rejected'
      const extra = info?.isUsingOverage === true || info?.overageInUse === true || info?.rateLimitGraceActive === true
      const resetsAt = typeof info?.resetsAt === 'number' ? info.resetsAt * 1000 : undefined
      if (refused && !extra && (resetsAt === undefined || resetsAt > this.now())) {
        this.lastStop = { resetsAt, window: typeof info?.rateLimitType === 'string' ? info.rateLimitType : '' }
      }
      return false
    }
    if (!isLimitRefusal(event)) return false
    this.ranIntoLimit(isHead)
    return true
  }

  /**
   * A limit refused the run's work. It rests until the window resets, then carries on by itself - unless the
   * reset is more than six hours away, which ends it. Choosing another account in the panel moves it there at
   * once (see [follow]).
   */
  private ranIntoLimit(isHead: boolean): void {
    if (this.phase === 'over' || this.restingOnLimit) return
    // The refused turn closes with a result of its own: it is not an answer.
    if (isHead) this.headInterrupted = true
    else this.cardInterrupted = true
    const now = this.now()
    const until = this.lastStop?.resetsAt
    const window = this.lastStop?.window ?? ''
    this.lastStop = undefined
    if (until !== undefined && until - now > LIMIT_WAIT_MS) {
      return this.end('failed', 'refused', `the ${WINDOW_NAMES[window] ?? 'usage'} limit refused the run, and it resets in more than six hours`)
    }
    const at = Math.max(until ?? now + UNKNOWN_RESET_MS, now + MIN_WAIT_MS) + RESET_SLACK_MS
    // Nothing to interrupt: the refused turn is already ending.
    if (this.phase !== 'paused') this.standStill()
    this.restingOnLimit = true
    this.current = { ...this.current, limit: { account: this.account, window, until: at, reason: 'limit' } }
    this.noteMove({ reason: 'limit', from: this.options.labelOf?.(this.account) ?? this.account, to: '', waits: true, window, until: at })
    this.restTimer = setTimeout(() => this.wake(), Math.max(0, at - now))
    this.restTimer.unref()
    this.changed()
  }

  private wake(): void {
    if (!this.restingOnLimit) return
    this.stopResting()
    this.carryOnFromPause()
  }

  private stopResting(): void {
    this.restingOnLimit = false
    if (this.restTimer) clearTimeout(this.restTimer)
    this.restTimer = undefined
    this.current = { ...this.current, limit: undefined }
  }

  /**
   * The person chose another account: the run follows, as every tab does. A process reads its credential
   * once, so the head and the card are raised again over their own conversations, once the turns that were
   * running have closed (8 s at most).
   */
  follow(account: string): void {
    if (this.phase === 'over' || account === this.account) return
    const env = this.options.environment?.(account)
    if (!env) return
    this.noteMove({ reason: 'choice', from: this.options.labelOf?.(this.account) ?? this.account, to: this.options.labelOf?.(account) ?? account })
    this.account = account
    this.env = env
    const resting = this.restingOnLimit
    if (resting) this.stopResting()
    const wasPaused = this.phase === 'paused' && !resting && !this.resumeDue
    this.dropResumeDue()
    if (this.phase !== 'paused') this.halt()
    if (this.pendingSwap?.timer) clearTimeout(this.pendingSwap.timer)
    const timer = setTimeout(() => this.swap(), SWAP_GRACE_MS)
    timer.unref()
    this.pendingSwap = { thenResume: !wasPaused, timer }
    this.changed()
    this.trySwap()
  }

  private trySwap(): void {
    if (this.pendingSwap && !this.headInterrupted && !this.cardInterrupted) this.swap()
  }

  private swap(): void {
    const swap = this.pendingSwap
    if (!swap || this.phase === 'over') return
    if (swap.timer) clearTimeout(swap.timer)
    this.pendingSwap = undefined
    this.headInterrupted = false
    this.cardInterrupted = false
    if (this.head) {
      this.head.stop()
      this.head = this.openHead(this.onDisk(this.current.headConversationId) ? this.current.headConversationId : '', this.unfenced)
      this.headTalking = false
    }
    const here = this.where()
    if (this.card && here) {
      this.card.stop()
      const conversation = this.onDisk(here.step.conversationId) ? here.step.conversationId : ''
      this.cardStartsOver = !conversation
      this.card = this.openCard(here.step, here.card, conversation)
    }
    this.changed()
    if (swap.thenResume) this.carryOnFromPause()
  }

  // --- Ending ------------------------------------------------------------------------------------------------

  /** Stopped by the person: what is going is taken down, and the run says so. */
  stop(): void {
    if (this.phase !== 'over') this.end('stopped', 'stopped', '')
  }

  /** The window is going away: the processes go, and the record is left as it was last written. */
  abandon(): void {
    if (this.phase !== 'over') this.takeEverythingDown()
  }

  private pastTheCeiling(now: number): boolean {
    return this.cardStartedAt > 0 && now - this.cardStartedAt >= (this.options.cardCeilingMs ?? CARD_CEILING_MS)
  }

  private tick(): void {
    const now = this.now()
    if (this.answeringPerson && this.personAskedAt > 0 && now - this.personAskedAt >= (this.options.headCeilingMs ?? HEAD_CEILING_MS)) {
      return this.end('failed', 'headSilent', 'the main thread stopped answering')
    }
    const step = this.current.steps[this.at]
    if (this.phase === 'card') {
      if (this.cardWaits && !this.helpers.busy(now)) return this.judgeTheCard(this.helpers.overdue(now))
      if (!this.pastTheCeiling(now)) return
      const hours = Math.round((this.options.cardCeilingMs ?? CARD_CEILING_MS) / 3_600_000)
      if (step && this.canTakeOver(false)) return this.takeOver(step, `it ran past its time (${hours} hours)`, step.said || step.summary)
      if (step) this.editStep(step.key, (s) => ({ ...s, failure: 'tooLong' }))
      return this.end('failed', 'tooLong', `${step?.title ?? 'A card'}: it ran past its time`)
    }
    if (this.phase === 'takeover' && this.pastTheCeiling(now)) {
      if (step) this.editStep(step.key, (s) => ({ ...s, failure: 'tooLong' }))
      return this.end('failed', 'tooLong', `${step?.title ?? 'A card'}: the main thread ran past its time finishing it`)
    }
    if (HEAD_PHASES.includes(this.phase) && this.headAskedAt > 0 && now - this.headAskedAt >= (this.options.headCeilingMs ?? HEAD_CEILING_MS)) {
      if (step) this.editStep(step.key, (s) => ({ ...s, failure: 'headSilent' }))
      this.end('failed', 'headSilent', 'the main thread stopped answering')
    }
  }

  private crashed(head: boolean): void {
    if (this.phase === 'over') return
    if (!head && (this.phase === 'takeover' || this.tookOver)) return
    const step = this.current.steps[this.at]
    if (!head && CARD_PHASES.includes(this.phase) && step && this.canTakeOver(false)) return this.takeOver(step, 'its process went away', step.said || step.summary)
    this.end('failed', 'crashed', head ? "the head's process went away" : "a step's process went away")
  }

  private takeEverythingDown(): void {
    this.setPhase('over')
    if (this.clock) clearInterval(this.clock)
    this.clock = undefined
    if (this.restTimer) clearTimeout(this.restTimer)
    this.restTimer = undefined
    this.restingOnLimit = false
    if (this.pendingSwap?.timer) clearTimeout(this.pendingSwap.timer)
    this.pendingSwap = undefined
    this.dropResumeDue()
    this.answeringPerson = false
    this.deferred = false
    this.toldImages.clear()
    this.carryingImages = new Map()
    this.closeCard()
    this.head?.stop()
    this.head = undefined
    this.questions.length = 0
    this.deciding = ''
  }

  private end(state: 'done' | 'failed' | 'stopped', failure: string, error: string): void {
    if (this.phase === 'over') return
    this.takeEverythingDown()
    const now = this.now()
    this.current = {
      ...this.current,
      state,
      finishedAt: now,
      failure: failure || this.current.failure,
      error: error || this.current.error,
      question: null,
      answering: false,
      limit: undefined,
      steps: this.current.steps.map((step) => {
        if (stepOver(step.state)) return step
        const begun = stepBegun(step.state)
        return {
          ...step,
          state: begun ? 'failed' : 'skipped',
          failure: step.failure || (begun ? (state === 'stopped' ? 'stopped' : 'crashed') : ''),
          finishedAt: step.finishedAt > 0 ? step.finishedAt : now,
          said: '',
        }
      }),
    }
    this.changed()
    this.options.onFinished(this.current)
  }

  private closeCard(): void {
    this.card?.stop()
    this.card = undefined
  }

  /** The phase, and with it the run's resting clock: a run paused or standing on a person's answer is not working. */
  private setPhase(phase: Phase): void {
    this.phase = phase
    const resting = phase === 'blocked' || phase === 'paused'
    const now = this.now()
    const since = this.current.restingSince ?? 0
    if (resting) {
      if (since === 0) this.current = { ...this.current, restingSince: now }
      return
    }
    if (since === 0) return
    const length = Math.max(0, now - since)
    const board = this.current.steps[this.at]
    const onBoard = board && stepBegun(board.state) && !stepOver(board.state) ? board.key : undefined
    this.current = {
      ...this.current,
      rested: (this.current.rested ?? 0) + length,
      restingSince: 0,
      steps: onBoard ? this.current.steps.map((s) => (s.key === onBoard ? { ...s, rested: (s.rested ?? 0) + length } : s)) : this.current.steps,
    }
  }

  private editStep(key: string, change: (step: ScenarioRunStep) => ScenarioRunStep): void {
    this.current = { ...this.current, steps: this.current.steps.map((step) => (step.key === key ? change(step) : step)) }
  }

  private changed(): void {
    try {
      this.options.onChange(this.current)
    } catch (error) {
      this.options.log?.(`scenarios: a run's listener stumbled: ${String(error)}`)
    }
  }
}
