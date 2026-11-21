import { command, target, type ToolPermission } from '../Permissions'

type Event = Record<string, unknown>
const str = (value: unknown): string => (typeof value === 'string' ? value : '')

/**
 * What a session said at the ends of its turn - every end a hook sent it back to work from, then the last.
 * Ported from TurnEndings.kt: a card's answer is all of these, not the CLI's `result` alone.
 */
export class TurnEndings {
  private message = ''
  private words: string[] = []
  private going: string[] = []
  last: string[] = []

  read(event: Event): void {
    if (event.type === 'result') return this.finish(event)
    if (event.type === 'assistant') return this.gather(event)
    if (event.type === 'stream_event') return this.close(event)
  }

  clear(): void {
    this.message = ''
    this.words = []
    this.going = []
    this.last = []
  }

  private own(event: Event): boolean {
    return !str(event.parent_tool_use_id)
  }

  private gather(event: Event): void {
    if (!this.own(event)) return
    const body = event.message as Event | undefined
    if (!body) return
    const id = str(body.id)
    if (id !== this.message) {
      this.message = id
      this.words = []
    }
    if (!Array.isArray(body.content)) return
    for (const block of body.content as Event[]) {
      if (block?.type !== 'text') continue
      const text = str(block.text).trim()
      if (text) this.words.push(text)
    }
  }

  private close(event: Event): void {
    if (!this.own(event)) return
    const inner = event.event as Event | undefined
    if (inner?.type !== 'message_delta') return
    if (str((inner.delta as Event | undefined)?.stop_reason) !== 'end_turn') return
    if (this.words.length > 0) this.going.push(this.words.join('\n\n'))
    this.message = ''
    this.words = []
  }

  private finish(event: Event): void {
    const said = str(event.result).trim()
    const endings = [...this.going]
    // The words of a message that never closed with a delta are still the turn's.
    if (this.words.length > 0) endings.push(this.words.join('\n\n'))
    if (said && !endings[endings.length - 1]?.includes(said)) endings.push(said)
    this.last = endings
    this.going = []
    this.message = ''
    this.words = []
  }
}

/** The cost and tokens a turn's `result` reports: the cost is the process's running total. */
export const spentIn = (event: Event): { total?: number; tokens: number } | undefined => {
  if (event.type !== 'result') return undefined
  const usage = event.usage as Record<string, unknown> | undefined
  const tokens = ['input_tokens', 'output_tokens', 'cache_creation_input_tokens', 'cache_read_input_tokens'].reduce(
    (sum, name) => sum + (typeof usage?.[name] === 'number' ? (usage[name]) : 0),
    0,
  )
  return { ...(typeof event.total_cost_usd === 'number' ? { total: event.total_cost_usd } : {}), tokens }
}

// --- What a card asks -------------------------------------------------------------------------------------

const questionsOf = (request: ToolPermission): Event[] =>
  Array.isArray(request.input.questions) ? (request.input.questions as unknown[]).filter((q): q is Event => Boolean(q) && typeof q === 'object') : []

const labelsOf = (question: Event): string[] =>
  Array.isArray(question.options) ? (question.options as Event[]).map((option) => str(option?.label)).filter(Boolean) : []

/** What a card stopped on, in words: the question, or the command or file the tool wants. */
export const questionTitle = (request: ToolPermission): string => {
  if (request.toolName === 'AskUserQuestion') return str(questionsOf(request)[0]?.question)
  return command(request.toolName, request.input) || target(request.toolName, request.input)
}

export const questionOptions = (request: ToolPermission): string[] =>
  request.toolName === 'AskUserQuestion' ? labelsOf(questionsOf(request)[0] ?? {}) : []

/**
 * The answers to a card's AskUserQuestion, under `answers` as the tool takes them: an option whose label the
 * text names, else the text itself. Undefined for any other tool.
 */
export const questionAnswers = (request: ToolPermission, text: string): Record<string, unknown> | undefined => {
  if (request.toolName !== 'AskUserQuestion') return undefined
  const said = text.trim()
  const chosen: Record<string, string> = {}
  for (const question of questionsOf(request)) {
    const label = str(question.question)
    if (!label) continue
    const labels = labelsOf(question)
    chosen[label] =
      labels.find((l) => l.toLowerCase() === said.toLowerCase()) ?? labels.find((l) => said.toLowerCase().includes(l.toLowerCase())) ?? said
  }
  return Object.keys(chosen).length > 0 ? { answers: chosen } : undefined
}

// --- The words as they come ---------------------------------------------------------------------------------

export const BREAK = '\n\n'
const FENCE = /^[ \t]*(`{3,})([^`]*)$/

/** A piece of what a session is writing now: a text delta, or a break before a new text block. */
export const livePiece = (event: Event): string | undefined => {
  if (event.type !== 'stream_event' || str(event.parent_tool_use_id)) return undefined
  const inner = event.event as Event | undefined
  if (inner?.type === 'content_block_start') return (inner.content_block as Event | undefined)?.type === 'text' ? BREAK : undefined
  if (inner?.type === 'content_block_delta') {
    const delta = inner.delta as Event | undefined
    return delta?.type === 'text_delta' && str(delta.text) ? str(delta.text) : undefined
  }
  return undefined
}

const openFence = (text: string): string | undefined => {
  let open: string | undefined
  let length = 0
  for (const line of text.split('\n')) {
    const match = FENCE.exec(line)
    if (!match) continue
    const ticks = match[1].length
    if (open === undefined) {
      open = line.trim()
      length = ticks
    } else if (ticks === length && !match[2].trim()) open = undefined
  }
  return open
}

/** The newest [limit] characters, cut on a paragraph, a line or a word, an open code fence kept open. */
export const newest = (text: string, limit: number): string => {
  if (text.length <= limit) return text
  const from = text.length - limit
  const window = text.slice(from)
  const half = limit / 2
  const within = (at: number): number | undefined => (at >= 0 && at < half ? at : undefined)
  const paragraph = within(window.indexOf(BREAK))
  const line = within(window.indexOf('\n'))
  const word = within(window.indexOf(' '))
  const cut = paragraph !== undefined ? from + paragraph + BREAK.length : line !== undefined ? from + line + 1 : word !== undefined ? from + word + 1 : from
  const kept = text.slice(cut).replace(/^\n+/, '')
  const fence = openFence(text.slice(0, cut))
  if (fence !== undefined) return `${fence}\n${kept}`
  return paragraph === undefined && line === undefined ? `...${kept}` : kept
}

export const addLive = (said: string, piece: string, limit: number): string =>
  piece === BREAK ? (said.trim() ? said.trimEnd() + BREAK : said) : newest(said + piece, limit)

// --- A card's helpers in the background ---------------------------------------------------------------------

const REPORTING = new Set(['', 'local_agent', 'local_workflow', 'mcp_task'])
/** A command a helper started is waited for, but not longer than this. */
export const HELPERS_COMMAND_MS = 30 * 60_000

/**
 * What a card started in the background and has not heard back from - its turn ending meanwhile is not its
 * answer: their reports start its next turn. Ported from BackgroundWork.kt.
 */
export class BackgroundWork {
  private readonly going = new Set<string>()
  private readonly commands = new Set<string>()
  private readonly helpersCommands = new Map<string, number>()
  private levels = false

  busy(now = Date.now()): boolean {
    if (this.going.size > 0) return true
    return [...this.commands].some((id) => {
      const at = this.helpersCommands.get(id)
      return at !== undefined && now - at < HELPERS_COMMAND_MS
    })
  }

  overdue(now = Date.now()): boolean {
    return [...this.commands].some((id) => {
      const at = this.helpersCommands.get(id)
      return at !== undefined && now - at >= HELPERS_COMMAND_MS
    })
  }

  read(event: Record<string, unknown>, now = Date.now()): void {
    if (event.type !== 'system') return
    const live = (task: Record<string, unknown>): boolean => Boolean(str(task.task_id)) && task.ambient !== true && task.skip_transcript !== true
    const waitedFor = (task: Record<string, unknown>): boolean => live(task) && REPORTING.has(str(task.task_type))
    const command = (task: Record<string, unknown>): boolean => live(task) && str(task.task_type) === 'local_bash'
    switch (event.subtype) {
      case 'background_tasks_changed': {
        if (!Array.isArray(event.tasks)) return
        const tasks = (event.tasks as unknown[]).filter((t): t is Record<string, unknown> => Boolean(t) && typeof t === 'object')
        this.levels = true
        this.going.clear()
        for (const task of tasks) if (waitedFor(task)) this.going.add(str(task.task_id))
        this.commands.clear()
        for (const task of tasks) if (command(task)) this.commands.add(str(task.task_id))
        return
      }
      case 'task_started':
        if (command(event) && event.owned_by_subagent === true) this.helpersCommands.set(str(event.task_id), now)
        if (this.levels) return
        if (waitedFor(event)) this.going.add(str(event.task_id))
        if (command(event)) this.commands.add(str(event.task_id))
        return
      case 'task_notification':
        this.helpersCommands.delete(str(event.task_id))
        if (this.levels) return
        this.going.delete(str(event.task_id))
        this.commands.delete(str(event.task_id))
        return
    }
  }
}
