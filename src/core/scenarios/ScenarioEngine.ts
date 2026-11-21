import type { ScenarioCard, ScenarioRunStep, ScenarioStage } from '../../../webview/src/protocol'
import { fillInputs, fillSlots, passesOf, plan, slotsToFill } from '../../../webview/src/scenarios/rules'
import { ClaudeProcess } from '../ClaudeProcess'
import { allow, deny, parsePermission, type ToolPermission } from '../Permissions'
import { judge } from './HeadFence'
import {
  CARD_BRIEFING,
  HEAD_BRIEFING,
  NO_OBJECT,
  anotherPassRequest,
  answerFlag,
  answerText,
  handover,
  opening,
  questionRequest,
  readEndings,
  verdictRequest,
} from './HeadTalk'
import { type StoredRun, stepBegun, stepOver } from './ScenarioRun'
import { TurnEndings, addLive, livePiece, questionAnswers, questionOptions, questionTitle, spentIn } from './Turns'

type Event = Record<string, unknown>

/** What the engine is waiting for; exactly one at a time. */
type Phase = 'opening' | 'slots' | 'card' | 'question' | 'verdict' | 'again' | 'blocked' | 'paused' | 'over'

const HEAD_PHASES: Phase[] = ['opening', 'slots', 'question', 'verdict', 'again']

const CARD_CEILING_MS = 3 * 60 * 60_000
const HEAD_CEILING_MS = 30 * 60_000
const TICK_MS = 30_000
const SAID_CHARS = 1200
const SUMMARY_CHARS = 4000
const NOTE_CHARS = 1200
const DETAIL_CHARS = 2000

const CARRY_ON = 'Carry on from where you stopped.'
const CARD_CARRY_ON = `${CARRY_ON} Helpers you had started in the background did not survive the stop: start again any you still need.`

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
      env: launch.env,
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

  send(text: string): boolean {
    const said = this.briefing ? `${this.briefing}\n\n---\n\n${text}` : text
    this.briefing = undefined
    return this.process.sendPrompt(said)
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
 * One run of one scenario, from the head coming up to the last card being judged. Ported (in part, lot
 * S1b-2) from ScenarioEngine.kt.
 *
 * The shape belongs to this file: which stage is next, how many passes it gets, which card comes after
 * which, and the ceilings that stop a night from spending itself. The judgement belongs to the head: what to
 * put in a card's slots, whether what came back is done, what to answer a card that stopped to ask. A state
 * machine driven by what the processes say; Node runs it on one thread, so no two answers race.
 */
export class ScenarioEngine {
  private current: StoredRun
  private readonly scenario
  private phase: Phase = 'opening'
  private head?: Session
  private card?: Session
  /** Where in the steps the front of the work is. */
  private at = 0
  /** How many times the head has sent the current card back to work. */
  private nudges = 0
  /** What the head was asked and has not answered, and when. */
  private headAskedAt = 0
  /** Whether the question on the head has been put a second time already. */
  private reasked = false
  private readonly headTurn = new TurnEndings()
  private readonly cardTurn = new TurnEndings()
  private headCost = 0
  private cardCost = 0
  /** The questions the card stands on, oldest first, and the one the head is deciding. */
  private readonly questions: ToolPermission[] = []
  private deciding = ''
  /** The card's turn ended while a question was still open on it. */
  private cardTurnEnded = false
  private cardStartedAt = 0
  private clock?: NodeJS.Timeout
  /** What a paused run goes back to, and what the head was asked and has not answered - put again on resume. */
  private resumeTo: Phase = 'opening'
  private pendingHead = ''
  /** An interrupt of ours is in flight: the turn it ends is not an answer. */
  private headInterrupted = false
  private cardInterrupted = false

  constructor(private readonly options: EngineOptions) {
    this.current = options.run
    this.scenario = options.run.snapshot
  }

  get run(): StoredRun {
    return this.current
  }

  private now(): number {
    return this.options.now?.() ?? Date.now()
  }

  // --- Starting ------------------------------------------------------------------------------------------

  begin(): void {
    const steps: ScenarioRunStep[] = plan(this.scenario).map((planned) => ({
      key: planned.key,
      cardId: planned.cardId,
      stageId: planned.stageId,
      pass: planned.pass,
      title: planned.title,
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
    }))
    this.current = { ...this.current, steps, total: steps.length, state: 'running' }
    this.head = this.openHead()
    this.setPhase('opening')
    this.watchTheClock()
    this.askHead(opening(this.scenario, this.options.launch.cwd, this.current.inputs, steps.length))
    this.changed()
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
          return { ...pastTheGap(step), state: 'waiting', finishedAt: 0, failure: '', error: '', said: '', verdict: '', verdictReason: '' }
        }
        return {
          ...step,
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
        }
      }),
    }
    this.headCost = Math.max(0, this.current.cost - this.current.steps.reduce((sum, step) => sum + step.cost, 0))
    this.cardCost = 0
    this.head = this.openHead(this.current.headConversationId)
    this.watchTheClock()
    this.at = point.at
    const here = this.where()
    if (point.begun && here && here.step.conversationId) {
      const { step, card } = here
      const words = cut?.verdictReason ? `${CARD_CARRY_ON} The main thread judged it not done yet: ${cut.verdictReason}` : CARD_CARRY_ON
      this.nudges = 0
      this.cardCost = step.cost
      this.freshCardTurn()
      this.editStep(step.key, (s) => ({ ...s, state: 'running' }))
      this.card = this.openCard(step, card, step.conversationId)
      this.setPhase('card')
      this.cardStartedAt = now
      this.card.send(words)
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

  private openHead(resume = ''): Session {
    const session: Session = new Session(
      this.options.launch,
      {
        model: this.scenario.head.model || this.options.launch.defaultModel,
        effort: this.scenario.head.effort || this.options.launch.defaultEffort,
        // The head asks before anything; its fence answers (see onHeadPermission).
        mode: 'default',
        briefing: HEAD_BRIEFING,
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
    const session: Session = new Session(
      this.options.launch,
      {
        model: definition.model || this.scenario.head.model || this.options.launch.defaultModel,
        effort: definition.effort || this.scenario.head.effort || this.options.launch.defaultEffort,
        mode: definition.permissionMode || this.scenario.head.permissionMode,
        briefing: CARD_BRIEFING,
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

  // --- What the processes say ------------------------------------------------------------------------------

  private onHeadEvent(event: Event): void {
    this.headTurn.read(event)
    const spent = spentIn(event)
    if (spent) {
      const cost = spent.total === undefined ? 0 : spent.total < this.headCost ? spent.total : spent.total - this.headCost
      if (spent.total !== undefined) this.headCost = spent.total
      this.current = { ...this.current, cost: this.current.cost + cost, tokens: this.current.tokens + spent.tokens }
    }
    if (event.type === 'result' && this.headInterrupted) {
      // The end of the turn our pause cut short: the question is put again on resume.
      this.headInterrupted = false
      this.headTurn.clear()
      return
    }
    if (event.type === 'result') {
      if (event.is_error === true && this.phase !== 'over') {
        const failure = this.current.headConversationId ? 'refused' : 'noHead'
        return this.end('failed', failure, typeof event.result === 'string' ? event.result : 'the main thread failed')
      }
      this.closeHeadTurn()
    }
  }

  private onCardEvent(key: string, event: Event): void {
    this.cardTurn.read(event)
    const spent = spentIn(event)
    if (spent) {
      const cost = spent.total === undefined ? 0 : spent.total < this.cardCost ? spent.total : spent.total - this.cardCost
      if (spent.total !== undefined) this.cardCost = spent.total
      this.current = { ...this.current, cost: this.current.cost + cost, tokens: this.current.tokens + spent.tokens }
      this.editStep(key, (s) => ({ ...s, cost: s.cost + cost, tokens: s.tokens + spent.tokens }))
    }
    const piece = livePiece(event)
    if (piece !== undefined && this.phase === 'card') {
      this.editStep(key, (s) => ({ ...s, said: addLive(s.said, piece, SAID_CHARS) }))
      this.changed()
    }
    if (event.type === 'result' && this.cardInterrupted) {
      this.cardInterrupted = false
      this.cardTurn.clear()
      return
    }
    if (event.type === 'result') this.closeCardTurn()
  }

  // --- The head ----------------------------------------------------------------------------------------------

  private askHead(text: string): void {
    this.reasked = false
    this.askAgain(text)
  }

  private askAgain(text: string): void {
    const session = this.head
    if (!session) return
    this.pendingHead = text
    this.headAskedAt = this.now()
    this.headTurn.clear()
    session.send(text)
  }

  private closeHeadTurn(): void {
    if (!HEAD_PHASES.includes(this.phase)) return
    const reply = readEndings(this.headTurn.last)
    if (reply.words) this.note(reply.words, this.phase === 'opening' ? '' : (this.current.steps[this.at]?.key ?? ''))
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
    }
    this.changed()
  }

  /** The head may read the project, never change it: every permission it asks for is judged by the fence. */
  private onHeadPermission(session: Session, request: ToolPermission): void {
    const verdict = judge(request)
    session.answer(request.requestId, verdict.ok, verdict.why, request.input)
  }

  private note(text: string, stepKey: string): void {
    const last = this.current.notes.reduce((max, note) => Math.max(max, note.at), 0)
    this.current = { ...this.current, notes: [...this.current.notes, { at: Math.max(this.now(), last + 1), stepKey, text: shorten(text, NOTE_CHARS) }] }
  }

  // --- The walk ----------------------------------------------------------------------------------------------

  private where(): { step: ScenarioRunStep; stage: ScenarioStage; card: ScenarioCard } | undefined {
    const step = this.current.steps[this.at]
    const stage = step ? this.scenario.stages.find((s) => s.id === step.stageId) : undefined
    const card = stage?.cards.find((c) => c.id === step?.cardId)
    return step && stage && card ? { step, stage, card } : undefined
  }

  private beginStep(): void {
    if (!this.current.steps[this.at]) return this.end('done', '', '')
    const here = this.where()
    if (!here) return this.end('failed', 'crashed', 'a step of this run points at a card that is not in it')
    const { step, stage, card } = here
    if (stage.each) return this.end('failed', 'crashed', 'a stage that runs once per item of a list cannot be run by this version of Codeside yet')
    this.nudges = 0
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
        prompt: fillSlots(fillInputs(card.prompt, this.current.inputs), {}),
        retries: this.scenario.head.retries,
        item: step.item,
      }),
    )
    this.changed()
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
    const prompt = fillSlots(fillInputs(card.prompt, this.current.inputs), filled)
    this.editStep(step.key, (s) => ({ ...s, slots: filled, prompt, state: 'running', said: '' }))
    this.card = this.openCard(step, card)
    this.setPhase('card')
    this.cardStartedAt = this.now()
    this.card.send(prompt)
  }

  private freshCardTurn(): void {
    this.cardTurn.clear()
    this.cardTurnEnded = false
  }

  private closeCardTurn(): void {
    if (this.phase === 'question' || this.phase === 'blocked') {
      this.cardTurnEnded = true
      return
    }
    if (this.phase === 'card') this.judgeTheCard()
  }

  private judgeTheCard(): void {
    const here = this.where()
    if (!here) return
    const { step, card } = here
    this.cardTurnEnded = false
    const endings = this.cardTurn.last
    const answer = endings.join('\n\n')
    this.editStep(step.key, (s) => ({ ...s, state: 'judging', said: '', summary: shorten(answer, SUMMARY_CHARS) }))
    this.setPhase('verdict')
    this.askHead(
      verdictRequest({ card, endings, ok: answer.trim() !== '', nudgesLeft: Math.max(0, this.scenario.head.retries - this.nudges) }),
    )
    this.changed()
  }

  private takeVerdict(body: Record<string, unknown>): void {
    const step = this.current.steps[this.at]
    if (!step) return
    const retry = answerText(body, 'retry')
    const reason = answerText(body, 'reason')
    if (retry.trim() && this.nudges < this.scenario.head.retries) {
      this.nudges += 1
      this.editStep(step.key, (s) => ({ ...s, state: 'running', nudges: [...s.nudges, retry], said: '' }))
      this.setPhase('card')
      this.cardStartedAt = this.now()
      this.freshCardTurn()
      this.card?.send(retry)
      return
    }
    const done = answerFlag(body, 'done') ?? !retry.trim()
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

  // --- A card's questions --------------------------------------------------------------------------------

  private onCardQuestion(request: ToolPermission): void {
    if (this.phase === 'over') return
    const step = this.current.steps[this.at]
    if (!step) return
    this.questions.push(request)
    this.editStep(step.key, (s) => ({ ...s, state: 'asking' }))
    // Paused: the question waits, and is put when the run resumes.
    if (this.phase === 'paused') return
    if (this.questions.length > 1) return this.changed()
    this.putQuestion(step, request)
  }

  private putQuestion(step: ScenarioRunStep, request: ToolPermission): void {
    if (this.scenario.head.onQuestion === 'stop') {
      this.setPhase('blocked')
      this.current = { ...this.current, state: 'blocked' }
      this.standOn(step, request)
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
      this.judgeTheCard()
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
    // The head's answer to it, when it comes, finds nothing to answer and moves on.
    if (this.phase === 'question') return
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

  // --- Ending ------------------------------------------------------------------------------------------------

  // --- Pausing ----------------------------------------------------------------------------------------------

  /**
   * A full stop in which nothing dies: the turn under way is cut short as Escape does it, the processes stay
   * up and remember everything, and the run's clock stops.
   */
  pause(): void {
    if (this.phase === 'over' || this.phase === 'paused') return
    if (HEAD_PHASES.includes(this.phase) && this.headAskedAt > 0) {
      this.headInterrupted = true
      this.head?.process.interrupt()
    }
    if (this.phase === 'card') {
      this.cardInterrupted = true
      this.card?.process.interrupt()
    }
    this.resumeTo = this.phase
    this.setPhase('paused')
    this.current = {
      ...this.current,
      state: 'paused',
      steps: this.current.steps.map((step) => (stepOver(step.state) || step.state === 'waiting' ? step : { ...step, state: 'paused' })),
    }
    this.changed()
  }

  /** Back to what it was doing: the head is asked again what it was asked, a card is told to carry on. */
  resume(): void {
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
      return this.changed()
    }
    const back = this.resumeTo
    this.setPhase(back)
    this.current = { ...this.current, state: back === 'blocked' ? 'blocked' : 'running' }
    if (back === 'card' && step) {
      this.editStep(step.key, (s) => ({ ...s, state: 'running' }))
      this.cardStartedAt = this.now()
      this.freshCardTurn()
      this.card?.send(CARD_CARRY_ON)
    } else if (back === 'blocked' && step) {
      this.editStep(step.key, (s) => ({ ...s, state: 'asking' }))
    } else if (HEAD_PHASES.includes(back)) {
      if (step && back !== 'opening') this.editStep(step.key, (s) => ({ ...s, state: 'judging' }))
      this.askAgain(this.pendingHead || CARRY_ON)
    }
    this.changed()
  }

  /** Stopped by the person: what is going is taken down, and the run says so. */
  stop(): void {
    if (this.phase !== 'over') this.end('stopped', 'stopped', '')
  }

  /** The window is going away: the processes go, and the record is left as it was last written. */
  abandon(): void {
    if (this.phase !== 'over') this.takeEverythingDown()
  }

  private tick(): void {
    const now = this.now()
    if (this.phase === 'card' && this.cardStartedAt > 0 && now - this.cardStartedAt >= (this.options.cardCeilingMs ?? CARD_CEILING_MS)) {
      const step = this.current.steps[this.at]
      if (step) this.editStep(step.key, (s) => ({ ...s, failure: 'tooLong' }))
      return this.end('failed', 'tooLong', `${step?.title ?? 'A card'}: it ran past its time`)
    }
    if (HEAD_PHASES.includes(this.phase) && this.headAskedAt > 0 && now - this.headAskedAt >= (this.options.headCeilingMs ?? HEAD_CEILING_MS)) {
      const step = this.current.steps[this.at]
      if (step) this.editStep(step.key, (s) => ({ ...s, failure: 'headSilent' }))
      this.end('failed', 'headSilent', 'the main thread stopped answering')
    }
  }

  private crashed(head: boolean): void {
    if (this.phase === 'over') return
    this.end('failed', 'crashed', head ? "the head's process went away" : "a step's process went away")
  }

  private takeEverythingDown(): void {
    this.setPhase('over')
    if (this.clock) clearInterval(this.clock)
    this.clock = undefined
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

  /** The phase, and with it the run's resting clock: a run standing on a person's answer is not working. */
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
