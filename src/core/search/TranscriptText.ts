/** Who said it - the two voices a search can find, named as the page names them. */
export type Speaker = 'you' | 'claude'

/** One message as the search knows it: enough to find it, to show it and to jump to it. */
export interface IndexedMessage {
  conversation: string
  /** The transcript's own name for the line - what the feed scrolls to. */
  uuid: string
  /** Epoch milliseconds; zero when the line carried no time. */
  at: number
  speaker: Speaker
  text: string
}

/** How much of one message is kept: a pasted log's hundredth kilobyte is not what anybody searches for. */
export const MAX_TEXT_CHARS = 20_000

const MESSAGE = '"type":"user"'
const REPLY = '"type":"assistant"'
const TOOL_RESULT = '"type":"tool_result"'
const TEXT_BLOCK = '"type":"text"'
const META = '"isMeta":true'
const SIDECHAIN = '"isSidechain":true'
const COMPACT_SUMMARY = '"isCompactSummary":true'
const NO_CONTENT = '(no content)'
const INTERRUPTED = '[Request interrupted'
const CARRY_ON = '<panel-carry-on'

const REMINDER = /<system-reminder>[\s\S]*?<\/system-reminder>/g
const SHELL_INPUT = /<bash-input>([\s\S]*?)<\/bash-input>/g
const SHELL_REST = /<bash-(stdout|stderr|exit-code)>[\s\S]*?<\/bash-\1>/g
const BLANK_LINES = /\n[ \t]*\n(?:[ \t]*\n)+/g

const COMMAND_NAME = /<command-name>([\s\S]*?)<\/command-name>/
const COMMAND_MESSAGE = /<command-message>([\s\S]*?)<\/command-message>/
const COMMAND_ARGS = /<command-args>([\s\S]*?)<\/command-args>/

const tag = (pattern: RegExp, text: string): string => text.match(pattern)?.[1]?.trim() ?? ''

/** A slash command's wrapping as the command it was: `/deploy staging`. */
export const commandTitle = (text: string): string => {
  const name = tag(COMMAND_NAME, text) || tag(COMMAND_MESSAGE, text)
  if (!name) return ''
  const command = name.startsWith('/') ? name : `/${name}`
  const args = tag(COMMAND_ARGS, text)
  return (args ? `${command} ${args}` : command).slice(0, 120)
}

/** Whether a person's message is a slash command's wrapping rather than words they typed. */
export const isCommand = (text: string): boolean => {
  const trimmed = text.trim()
  return trimmed.startsWith('<command-name>') || trimmed.startsWith('<command-message>')
}

/**
 * A person's message without the shell's wrapping: a slash command is kept as the command, a `!` command
 * keeps its command line and loses its output, the CLI's reminders and notifications go.
 */
export const personWords = (raw: string): string | undefined => {
  const text = raw.trim()
  if (isCommand(text)) return commandTitle(text) || undefined
  if (text.startsWith('<local-command-') || text.startsWith('<task-notification>')) return undefined
  if (text.startsWith(INTERRUPTED)) return undefined

  const words = text
    .replace(REMINDER, '')
    .replace(SHELL_INPUT, (_, command: string) => `! ${command.trim()}`)
    .replace(SHELL_REST, '')
    .replace(BLANK_LINES, '\n\n')
    .trim()
  // The panel's "carry on" is said in the person's name, not by them.
  if (words.startsWith(CARRY_ON)) return undefined
  return words || undefined
}

const answerWords = (raw: string): string | undefined => {
  const text = raw.trim()
  return text === NO_CONTENT ? undefined : text.replace(BLANK_LINES, '\n\n')
}

/** Only the text blocks count: a tool call, a thought, an image and a tool's result are not words anybody said. */
const textOf = (content: unknown): string | undefined => {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return undefined
  const text = content
    .map((block) => {
      const b = block as { type?: unknown; text?: unknown } | null
      return b?.type === 'text' && typeof b.text === 'string' ? b.text : ''
    })
    .filter((t) => t.trim())
    .join('\n')
  return text || undefined
}

/**
 * The words in one transcript line, or undefined when it holds none worth finding. The cheap checks go
 * first and by substring: a project has tens of thousands of lines and some run to a hundred kilobytes.
 */
export const messageOf = (conversation: string, line: string): IndexedMessage | undefined => {
  if (!line.startsWith('{')) return undefined
  const spoken = line.includes(MESSAGE)
  const answered = line.includes(REPLY)
  if (!spoken && !answered) return undefined
  // The CLI's own marks, a subagent's side, and the summary a compaction hands the model: never on screen as said.
  if (line.includes(META) || line.includes(SIDECHAIN) || line.includes(COMPACT_SUMMARY)) return undefined
  if (spoken && line.includes(TOOL_RESULT) && !line.includes(TEXT_BLOCK)) return undefined
  if (answered && !line.includes(TEXT_BLOCK)) return undefined

  let payload: Record<string, unknown>
  try {
    payload = JSON.parse(line) as Record<string, unknown>
  } catch {
    return undefined
  }
  if (!payload || typeof payload !== 'object') return undefined
  const uuid = payload.uuid
  const message = payload.message as Record<string, unknown> | undefined
  if (typeof uuid !== 'string' || !message || typeof message !== 'object') return undefined

  // The CLI signs its own lines with a model in angle brackets: an interrupted turn, an API error.
  if (answered && typeof message.model === 'string' && message.model.startsWith('<')) return undefined

  const raw = textOf(message.content)
  if (raw === undefined) return undefined
  const text = (spoken ? personWords(raw) : answerWords(raw))?.trim().slice(0, MAX_TEXT_CHARS)
  if (!text) return undefined

  const parsed = typeof payload.timestamp === 'string' ? Date.parse(payload.timestamp) : NaN
  return { conversation, uuid, at: Number.isFinite(parsed) ? parsed : 0, speaker: spoken ? 'you' : 'claude', text }
}
