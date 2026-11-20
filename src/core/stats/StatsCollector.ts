import * as fs from 'node:fs'
import * as path from 'node:path'
import { editLines, isTestPath, writtenLines } from './Lines'
import { type DayRecord, isRealModel, localDate } from './StatsData'
import { type StatsLedger } from './StatsLedger'
import { type TranscriptTokens, hashOf, projectKeyOf } from './TranscriptTokens'

/**
 * What this project contributes to the statistics: the hub tells it about every live event of the
 * agent's stream, every message sent, every permission decided, and it writes the figures of the day
 * into the ledger. Ported from StatsCollector.kt and StatsPayload.kt.
 *
 * Time is marked by minute from three sources - a turn running (a ticker every half-minute), a person
 * acting, a hand on the keyboard (the page reports it) - and none of them can count a minute twice.
 */
export const TICK_MS = 30_000
const MINUTE_MS = 60_000
const HOUR_MS = 60 * MINUTE_MS
/** A turn under half a minute is a quick one; past ten minutes, a long haul. */
const QUICK_TURN_MS = 30_000
const LONG_TURN_MS = 10 * MINUTE_MS
/** A conversation untouched for this long counts as history when reopened. */
const HISTORIAN_AGE_MS = 30 * 24 * HOUR_MS
/** Before eight in the morning, and after midnight. */
const EARLY_HOURS = [5, 6, 7]
const LATE_HOURS = [0, 1, 2, 3, 4]

const EDIT_TOOLS = new Set(['Edit', 'MultiEdit', 'Write', 'NotebookEdit'])

type Json = Record<string, unknown>
const str = (value: unknown): string => (typeof value === 'string' ? value : '')
const int = (value: unknown): number => (typeof value === 'number' && Number.isFinite(value) ? value : 0)

/** The model's family in one word: "claude-sonnet-5" -> "Sonnet". */
export const familyOf = (model: string): string => {
  const lower = model.toLowerCase()
  for (const family of ['opus', 'sonnet', 'haiku', 'fable', 'mythos']) {
    if (lower.includes(family)) return family[0].toUpperCase() + family.slice(1)
  }
  return model
}

/** The command at the start of a message: "/compact now" -> "compact". */
export const slashCommandOf = (text: string): string | undefined => {
  const trimmed = text.trimStart()
  if (!trimmed.startsWith('/')) return undefined
  const name = trimmed.slice(1).split(/\s/)[0]?.toLowerCase()
  return name || undefined
}

interface ToolCall {
  name: string
  path: string
  added: number
  removed: number
  singleLine: boolean
}

interface Conversation {
  pending: Map<string, ToolCall>
  turnFiles: Set<string>
  turnTouchedTest: boolean
  lastModel: string
  conversationId: string
  /** The CLI reports the conversation's running cost: a turn's own is what it grew by. */
  lastCost: number
  /** Whether the last task list written was complete: a complete one is counted once. */
  todoComplete: boolean
  /** Epoch minutes this conversation was alive in. */
  minutes: Set<number>
}

const newConversation = (): Conversation => ({
  pending: new Map(),
  turnFiles: new Set(),
  turnTouchedTest: false,
  lastModel: '',
  conversationId: '',
  lastCost: 0,
  todoComplete: false,
  minutes: new Set(),
})

export interface CollectorOptions {
  ledger: StatsLedger
  tokens: TranscriptTokens
  cwd: string
  /** The editor's name, for the line under a shared picture of the tab. */
  ide: string
  clock?: () => number
  /** Where a past conversation's transcript is, to tell how old it is. */
  transcriptFile?: (conversationId: string) => string | undefined
}

export class StatsCollector {
  private readonly conversations = new Map<string, Conversation>()
  private readonly running = new Set<string>()
  /** The day each tab's conversation was last counted under: a conversation counts once a day. */
  private readonly countedSessions = new Map<string, string>()
  private turnEnds: number[] = []
  /** Forks made in each conversation tree, by its root. */
  private readonly forksByGroup = new Map<string, number>()
  private readonly ticker: ReturnType<typeof setInterval>
  private readonly clock: () => number
  readonly projectKey: string
  private readonly projectName: string

  constructor(private readonly options: CollectorOptions) {
    this.clock = options.clock ?? Date.now
    this.projectKey = projectKeyOf(path.resolve(options.cwd))
    this.projectName = path.basename(options.cwd)
    this.ticker = setInterval(() => this.tick(), TICK_MS)
    this.ticker.unref?.()
  }

  dispose(): void {
    clearInterval(this.ticker)
  }

  // --- The stream ----------------------------------------------------------------------------

  /** A live event of the agent's stream; a replay of the past is never handed here. */
  noteEvent(sessionId: string, event: Json): void {
    let conversation = this.conversations.get(sessionId)
    if (!conversation) {
      conversation = newConversation()
      this.conversations.set(sessionId, conversation)
    }
    switch (event.type) {
      case 'assistant':
        this.noteAssistant(conversation, event)
        break
      case 'user':
        this.noteToolResults(conversation, event)
        break
      case 'result':
        this.noteResult(sessionId, conversation, event)
        break
      case 'system':
        if (event.subtype === 'init' && str(event.session_id) && event.session_id !== conversation.conversationId) {
          conversation.conversationId = str(event.session_id)
          conversation.lastCost = 0
        }
        break
      case 'rate_limit_event':
        this.noteRateLimit(event)
        break
    }
  }

  private noteAssistant(conversation: Conversation, event: Json): void {
    const message = event.message as Json | undefined
    const model = str(message?.model)
    if (isRealModel(model)) conversation.lastModel = model
    const blocks = Array.isArray(message?.content) ? (message.content as Json[]) : []
    for (const block of blocks) if (block?.type === 'tool_use') this.noteToolUse(conversation, block)
  }

  private noteToolUse(conversation: Conversation, block: Json): void {
    const name = str(block.name)
    if (!name) return
    const id = str(block.id)
    const input = (block.input as Json | undefined) ?? {}
    this.update((day) => {
      const counted = name.startsWith('mcp__') ? 'MCP' : name
      day.tools.set(counted, (day.tools.get(counted) ?? 0) + 1)
    })

    if (name === 'TodoWrite') {
      const todos = Array.isArray(input.todos) ? (input.todos as Json[]) : []
      const complete = todos.length > 0 && todos.every((todo) => todo?.status === 'completed')
      if (complete && !conversation.todoComplete) this.update((day) => day.todosDone++)
      conversation.todoComplete = complete
      return
    }
    if (!id || !EDIT_TOOLS.has(name)) return

    const filePath = str(input.file_path) || str(input.notebook_path)
    let call: ToolCall
    if (name === 'Write') {
      call = { name, path: filePath, added: writtenLines(str(input.content)), removed: 0, singleLine: false }
    } else if (name === 'MultiEdit') {
      let added = 0
      let removed = 0
      for (const edit of Array.isArray(input.edits) ? (input.edits as Json[]) : []) {
        const change = editLines(str(edit?.old_string), str(edit?.new_string))
        added += change.added
        removed += change.removed
      }
      call = { name, path: filePath, added, removed, singleLine: false }
    } else {
      const change = editLines(str(input.old_string), str(input.new_string))
      call = { name, path: filePath, ...change }
    }
    conversation.pending.set(id, call)
  }

  private noteToolResults(conversation: Conversation, event: Json): void {
    const message = event.message as Json | undefined
    const blocks = Array.isArray(message?.content) ? (message.content as Json[]) : []
    for (const block of blocks) {
      if (block?.type !== 'tool_result') continue
      const id = str(block.tool_use_id)
      const call = conversation.pending.get(id)
      if (!call) continue
      conversation.pending.delete(id)
      if (block.is_error === true || !EDIT_TOOLS.has(call.name)) continue
      this.noteEdit(conversation, call)
    }
  }

  /** An edit that landed: refused and failed ones never get here. */
  private noteEdit(conversation: Conversation, call: ToolCall): void {
    const hash = call.path ? hashOf(call.path) : ''
    if (hash) conversation.turnFiles.add(hash)
    if (call.path && isTestPath(call.path)) conversation.turnTouchedTest = true
    this.update((day) => {
      day.edits++
      day.linesAdded += call.added
      day.linesRemoved += call.removed
      day.biggestEdit = Math.max(day.biggestEdit, call.added)
      if (call.singleLine) day.singleLineEdits++
      if (hash) day.files.add(hash)
      day.minutes.mark(this.minuteOfDay())
    })
  }

  private noteResult(sessionId: string, conversation: Conversation, event: Json): void {
    const duration = int(event.duration_ms)
    const usage = event.usage as Json | undefined
    const total = typeof event.total_cost_usd === 'number' ? event.total_cost_usd : undefined
    const model = conversation.lastModel ? familyOf(conversation.lastModel) : ''
    const files = conversation.turnFiles.size
    const touchedTest = conversation.turnTouchedTest
    conversation.turnFiles = new Set()
    conversation.turnTouchedTest = false
    conversation.pending.clear()
    // A total smaller than the last is a conversation started over: then it is all new.
    const cost = total === undefined ? 0 : total < conversation.lastCost ? total : total - conversation.lastCost
    if (total !== undefined) conversation.lastCost = total

    const now = this.clock()
    this.turnEnds = [...this.turnEnds.filter((end) => now - end <= HOUR_MS), now]
    const withinHour = this.turnEnds.length

    this.update((day) => {
      day.turns++
      day.turnMillis += duration
      day.longestTurnMillis = Math.max(day.longestTurnMillis, duration)
      if (duration > 0 && duration < QUICK_TURN_MS) day.quickTurns++
      if (duration >= LONG_TURN_MS) day.longTurns++
      day.maxTurnsInHour = Math.max(day.maxTurnsInHour, withinHour)
      day.maxFilesInTurn = Math.max(day.maxFilesInTurn, files)
      if (touchedTest) day.testTurns++
      if (usage) {
        day.tokensIn += int(usage.input_tokens)
        day.tokensOut += int(usage.output_tokens)
        day.tokensCacheRead += int(usage.cache_read_input_tokens)
        day.tokensCacheWrite += int(usage.cache_creation_input_tokens)
      }
      if (cost > 0) day.cost += cost
      if (model) day.models.set(model, (day.models.get(model) ?? 0) + 1)
      day.minutes.mark(this.minuteOfDay())
    })
    this.markConversation(sessionId, now)
  }

  /**
   * The five-hour window ran out - a real stop, not the warning before it nor work carrying on for money.
   * The CLI repeats the event every turn while the window stays out, so a window counts once, by its reset.
   */
  private noteRateLimit(event: Json): void {
    const info = event.rate_limit_info as Json | undefined
    if (!info) return
    const flag = (name: string): boolean => info[name] === true
    const resetsAt = typeof info.resetsAt === 'number' ? info.resetsAt * 1000 : undefined
    const stopped =
      str(info.status).toLowerCase() === 'rejected' &&
      !flag('isUsingOverage') &&
      !flag('overageInUse') &&
      !flag('rateLimitGraceActive') &&
      !(resetsAt !== undefined && resetsAt <= this.clock())
    const window = str(info.rateLimitType)
    if (!stopped || window.startsWith('seven_day')) return
    const mark = `:${window}:${resetsAt === undefined ? '' : String(resetsAt / 1000)}`
    this.update((day) => {
      if (!day.ranOutWindows.has(mark)) {
        day.ranOutWindows.add(mark)
        day.ranOutFiveHour++
      }
    })
  }

  // --- What people do ------------------------------------------------------------------------

  notePrompt(sessionId: string, text: string, images: number): void {
    const hour = new Date(this.clock()).getHours()
    const slash = slashCommandOf(text)
    this.update((day) => {
      day.prompts++
      if (EARLY_HOURS.includes(hour)) day.earlyPrompts++
      if (LATE_HOURS.includes(hour)) day.latePrompts++
      if (images > 0) day.attachments += images
      if (slash) day.slash.add(slash)
      day.minutes.mark(this.minuteOfDay())
    })
    this.markConversation(sessionId, this.clock())
  }

  /** What only the page can see: a hand on the keyboard, the chips in a message, a way of saying thanks. */
  noteClientEvent(payload: Json): void {
    switch (payload.kind) {
      case 'activity':
        this.update((day) => day.minutes.mark(this.minuteOfDay()))
        // The minute extends a chat already alive; it starts none.
        this.markConversation(str(payload.sessionId), this.clock(), false)
        break
      case 'prompt': {
        const attachments = Math.max(0, int(payload.attachments))
        const quotes = Math.max(0, int(payload.quotes))
        if (attachments === 0 && quotes === 0) return
        this.update((day) => {
          day.attachments += attachments
          day.quotes += quotes
        })
        break
      }
      case 'thanks': {
        const way = str(payload.way)
        if (way) this.update((day) => day.thanksWays.add(way))
        break
      }
    }
  }

  /** A past conversation reopened in a tab - a historian's find when it is a month old. */
  noteResumed(sessionId: string, conversationId: string): void {
    const file = this.options.transcriptFile?.(conversationId)
    let old = false
    try {
      old = file !== undefined && this.clock() - fs.statSync(file).mtimeMs >= HISTORIAN_AGE_MS
    } catch {
      // No file, no find.
    }
    this.conversations.delete(sessionId)
    this.countSession(sessionId)
    this.update((day) => {
      if (old) day.historian++
      day.minutes.mark(this.minuteOfDay())
    })
  }

  notePermission(toolName: string, decision: string): void {
    const denied = decision === 'deny'
    this.update((day) => {
      day.permissionsAsked++
      if (denied) day.permissionsDenied++
      else day.permissionsAllowed++
      if (denied && EDIT_TOOLS.has(toolName)) day.editsRefused++
      day.minutes.mark(this.minuteOfDay())
    })
  }

  notePlan(decision: string): void {
    this.update((day) => {
      if (decision === 'approve') day.plansApproved++
      day.minutes.mark(this.minuteOfDay())
    })
  }

  /** The most MCP servers connected at once. */
  noteMcp(connected: number): void {
    if (connected <= 0) return
    this.update((day) => (day.mcpConnected = Math.max(day.mcpConnected, connected)))
  }

  notePlugins(enabled: number): void {
    if (enabled <= 0) return
    this.update((day) => (day.plugins = Math.max(day.plugins, enabled)))
  }

  noteStatus(sessionId: string, running: boolean): void {
    if (!running) {
      this.running.delete(sessionId)
      return
    }
    this.running.add(sessionId)
    this.update((day) => day.minutes.mark(this.minuteOfDay()))
    this.markConversation(sessionId, this.clock())
  }

  /** A fork opened: written down as it opens, whether or not anything is ever said in it. */
  noteSessionOpened(sessionId: string, parentId: string | undefined, groupId: string, depth: number): void {
    if (!parentId) return
    const inTree = (this.forksByGroup.get(groupId) ?? 0) + 1
    this.forksByGroup.set(groupId, inTree)
    this.update((day) => {
      day.forks++
      day.maxForksInTree = Math.max(day.maxForksInTree, inTree)
      day.maxDepth = Math.max(day.maxDepth, depth)
      day.minutes.mark(this.minuteOfDay())
    })
  }

  noteSessionClosed(sessionId: string): void {
    this.conversations.delete(sessionId)
    this.running.delete(sessionId)
    this.countedSessions.delete(sessionId)
  }

  // --- Minutes -------------------------------------------------------------------------------

  tick(): void {
    if (this.running.size === 0) return
    const now = this.clock()
    this.update((day) => day.minutes.mark(this.minuteOfDay(now)))
    for (const sessionId of this.running) this.markConversation(sessionId, now)
  }

  private countSession(sessionId: string): void {
    if (!sessionId) return
    const date = localDate(this.clock())
    if (this.countedSessions.get(sessionId) === date) return
    this.countedSessions.set(sessionId, date)
    this.update((day) => day.sessions++)
  }

  /** This minute counts for one conversation, whose length is the day's high-water mark. `born`: may it start one. */
  private markConversation(sessionId: string, now: number, born = true): void {
    if (!sessionId) return
    let conversation = this.conversations.get(sessionId)
    if (!conversation) {
      if (!born) return
      conversation = newConversation()
      this.conversations.set(sessionId, conversation)
    }
    this.countSession(sessionId)
    conversation.minutes.add(Math.floor(now / MINUTE_MS))
    const total = conversation.minutes.size
    this.update((day) => (day.longestSession = Math.max(day.longestSession, total)))
  }

  // --- The payload ---------------------------------------------------------------------------

  /** The tab's figures (StatisticsData in protocol.ts). A first token reading is started before, so the tab says it is counting. */
  payload(): Json {
    this.options.tokens.readIfNever()
    const now = this.clock()
    const today = localDate(now)
    const ledger = this.options.ledger
    const achievements = ledger.achievements(today)
    return ledger.read((snapshot) => {
      const projectTokens = snapshot.tokensByProject()
      const keys = new Set([...snapshot.projects.keys(), ...projectTokens.keys()])
      return {
        type: 'statistics',
        now,
        since: snapshot.since,
        today,
        ide: this.options.ide,
        devicesPaired: snapshot.devicesPaired,
        project: { key: this.projectKey, name: snapshot.projects.get(this.projectKey)?.name ?? this.projectName },
        projects: [...keys].map((key) => {
          const tokens = projectTokens.get(key)
          const name = snapshot.projects.get(key)?.name
          return { key, name: name?.trim() ? name : (tokens?.name ?? ''), tokens: Object.fromEntries(tokens?.days ?? []) }
        }),
        days: [...snapshot.daysTogether()].map(([date, day]) => dayPayload(date, day)),
        tokensReading: this.options.tokens.isReading(),
        tokens: Object.fromEntries(snapshot.tokensByDay()),
        achievements: achievements.map((state) => ({
          id: state.id,
          tier: state.tier,
          steps: state.steps,
          value: state.value,
          ...(state.target !== undefined ? { target: state.target } : {}),
          ...(state.line !== undefined ? { line: state.line } : {}),
          earned: Object.fromEntries([...ledger.earnedAt(state.id)].map(([tier, at]) => [String(tier), at])),
        })),
      }
    })
  }

  // --- Helpers -------------------------------------------------------------------------------

  private update(change: (day: DayRecord) => void): void {
    this.options.ledger.update((snapshot) =>
      change(this.options.ledger.day(snapshot, this.projectKey, this.projectName, localDate(this.clock()))),
    )
  }

  private minuteOfDay(now = this.clock()): number {
    const date = new Date(now)
    return date.getHours() * 60 + date.getMinutes()
  }
}

/** Not part of what the tab is told: phone actions belong to the original's usage report. */
const DAY_PAYLOAD_SKIP = new Set(['phoneActions', 'updatedAt', 'cost'])

const dayPayload = (date: string, day: DayRecord): Json => {
  const out: Json = { date, minutes: day.minutes.count() }
  for (const [field, value] of Object.entries(day)) {
    if (typeof value === 'number' && value !== 0 && !DAY_PAYLOAD_SKIP.has(field)) out[field] = value
  }
  if (day.cost !== 0) out.cost = day.cost
  out.filesTouched = day.files.size
  if (day.tools.size) out.tools = Object.fromEntries(day.tools)
  if (day.models.size) out.models = Object.fromEntries(day.models)
  return out
}
