import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { aliveLines } from './Rewind'

/**
 * Past conversations, read from the CLI's own transcripts. Ported (simplified) from ClaudeHistory.kt.
 *
 * The CLI keeps one JSONL file per conversation in ~/.claude/projects/<slug>/<conversation id>.jsonl,
 * where <slug> is the working directory with every character other than a-z, A-Z and 0-9 turned into
 * a hyphen. CLAUDE_CONFIG_DIR moves ~/.claude elsewhere.
 */

export interface HistoryEntry {
  id: string
  title: string
  updatedAt: number
  messages: number
  titleSource: 'user' | 'llm' | 'heuristic'
}

/** Longer than this, the CLI cuts the folder's name and adds a hash of the path. */
const SLUG_LIMIT = 200

/** Java's String.hashCode, which the CLI uses for long paths: 31 * h + unit over UTF-16 units. */
const javaHash = (text: string): number => {
  let hash = 0
  for (let i = 0; i < text.length; i++) hash = (Math.imul(31, hash) + text.charCodeAt(i)) | 0
  return hash
}

export const slugFor = (workingDirectory: string): string => {
  const composed = workingDirectory.normalize('NFC')
  const whole = composed.replace(/[^a-zA-Z0-9]/g, '-')
  if (whole.length <= SLUG_LIMIT) return whole
  return `${whole.slice(0, SLUG_LIMIT)}-${Math.abs(javaHash(composed)).toString(36)}`
}

export const claudeHome = (): string => process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude')

/** The project's transcript folders: by its path and, if different, by its real path (symlinks, /tmp on macOS). */
export const projectDirectories = (workingDirectory: string): string[] => {
  const paths = new Set([workingDirectory])
  try {
    paths.add(fs.realpathSync(workingDirectory))
  } catch {
    // The folder is gone; its own path is all there is.
  }
  return [...paths]
    .map((p) => path.join(claudeHome(), 'projects', slugFor(p)))
    .filter((dir, index, all) => all.indexOf(dir) === index && fs.existsSync(dir))
}

export const transcriptFile = (workingDirectory: string, id: string): string | undefined =>
  projectDirectories(workingDirectory)
    .map((dir) => path.join(dir, `${id}.jsonl`))
    .find((file) => fs.existsSync(file))

/** Lines that look like a person's message on disk but were written by the CLI itself. */
const SERVICE_CONTENT = ['"content":"<local-command-', '"content":"<task-notification>']

/** The first line of a person's message, as a title: pasted context and image placeholders left out. */
export const firstText = (payload: Record<string, unknown>): string => {
  const content = (payload.message as Record<string, unknown> | undefined)?.content
  let text = ''
  if (typeof content === 'string') text = content
  else if (Array.isArray(content)) {
    const block = content.find((b) => (b as Record<string, unknown>)?.type === 'text') as { text?: string } | undefined
    text = block?.text ?? ''
  }
  // Drop pasted context and image placeholders, keep one line.
  const line = text.replace(/\[Image #\d+\]/g, '').split('\n').find((l) => l.trim() && !l.startsWith('@') && !l.startsWith('> '))
  const clean = (line ?? '').trim()
  return clean.length > 80 ? `${clean.slice(0, 79).replace(/\s+\S*$/, '')}…` : clean
}

/** Title and number of the person's own messages, in one pass over the file. */
const scan = (file: string): { title: string; messages: number; aiTitle?: string; customTitle?: string } => {
  let title = ''
  let messages = 0
  let aiTitle: string | undefined
  let customTitle: string | undefined
  // What a rewind cut is no longer part of the conversation: neither its title nor a message to count.
  for (const line of aliveLines(fs.readFileSync(file, 'utf8').split('\n'))) {
    if (!line.startsWith('{')) continue
    if (line.includes('"type":"ai-title"')) {
      try {
        const named = (JSON.parse(line) as { aiTitle?: unknown }).aiTitle
        if (typeof named === 'string' && named.trim()) aiTitle = named.trim()
      } catch {
        // A broken line names nothing.
      }
      continue
    }
    if (line.includes('"type":"custom-title"')) {
      try {
        const named = (JSON.parse(line) as { customTitle?: unknown }).customTitle
        customTitle = typeof named === 'string' && named.trim() ? named.trim() : undefined
      } catch {
        // A broken line names nothing.
      }
      continue
    }
    if (!line.includes('"type":"user"')) continue
    if (line.includes('"type":"tool_result"') || line.includes('"isMeta":true')) continue
    if (line.includes('"isCompactSummary":true')) continue
    if (SERVICE_CONTENT.some((mark) => line.includes(mark))) continue
    messages += 1
    if (title) continue
    try {
      title = firstText(JSON.parse(line) as Record<string, unknown>)
    } catch {
      // Keep looking.
    }
  }
  return { title, messages, aiTitle, customTitle }
}

type Scanned = ReturnType<typeof scan>

/** What [scan] found in each transcript, kept while the file has the same time and size: a CLI only appends. */
const scans = new Map<string, { mtime: number; size: number; found: Scanned }>()

const scanned = (file: string, mtime: number, size: number): Scanned => {
  const kept = scans.get(file)
  if (kept?.mtime === mtime && kept.size === size) return kept.found
  const found = scan(file)
  scans.set(file, { mtime, size, found })
  return found
}

/** The project's conversations, newest first; [hidden] ones (a scenario run's) are left out. */
export const listConversations = (workingDirectory: string, limit = 40, hidden: Set<string> = new Set()): HistoryEntry[] => {
  const newest = new Map<string, { file: string; id: string; mtime: number; size: number }>()
  for (const dir of projectDirectories(workingDirectory)) {
    for (const name of fs.readdirSync(dir)) {
      const id = name.slice(0, -'.jsonl'.length)
      if (!name.endsWith('.jsonl') || hidden.has(id)) continue
      const file = path.join(dir, name)
      const { mtimeMs: mtime, size } = fs.statSync(file)
      // Under the project's path and under its real path: one conversation, the newer file.
      if ((newest.get(id)?.mtime ?? -1) < mtime) newest.set(id, { file, id, mtime, size })
    }
  }
  const files = [...newest.values()].sort((a, b) => b.mtime - a.mtime)

  const entries: HistoryEntry[] = []
  for (const { file, id, mtime, size } of files) {
    if (entries.length >= limit) break
    try {
      const found = scanned(file, mtime, size)
      // A conversation without a single message is an abandoned launch.
      if (found.messages === 0) continue
      entries.push({
        id,
        title: found.customTitle ?? found.aiTitle ?? (found.title || 'untitled'),
        updatedAt: Math.round(mtime),
        messages: found.messages,
        titleSource: found.customTitle ? 'user' : found.aiTitle ? 'llm' : 'heuristic',
      })
    } catch {
      // An unreadable file is left out rather than breaking the list.
    }
  }
  return entries
}

/** Turns a transcript line into the event the live stream would have sent, or undefined. */
const replayEvent = (line: string): Record<string, unknown> | undefined => {
  if (!line.startsWith('{')) return undefined
  if (!line.includes('"type":"user"') && !line.includes('"type":"assistant"') && !line.includes('"subtype":"compact_boundary"')) {
    return undefined
  }
  // The summary a compaction hands the model was never on screen as the person's message.
  if (line.includes('"isCompactSummary":true')) return undefined
  let event: Record<string, unknown>
  try {
    event = JSON.parse(line) as Record<string, unknown>
  } catch {
    return undefined
  }
  if (event.type !== 'user' && event.type !== 'assistant' && !(event.type === 'system' && event.subtype === 'compact_boundary')) {
    return undefined
  }
  // On disk a person's plain message is a string; the stream always sends blocks.
  const message = event.message as Record<string, unknown> | undefined
  if (message && typeof message.content === 'string') {
    event = { ...event, message: { ...message, content: [{ type: 'text', text: message.content }] } }
  }
  return event
}

export interface Page {
  events: Record<string, unknown>[]
  /** The model the conversation last answered on, for reopening it on the same one; '' when unknown. */
  model: string
  /** The uuid of the first event of this page when there is more above it; undefined at the beginning. */
  cursor?: string
}

/**
 * A page of the conversation, ending just before `before` (a uuid), or at the end when absent.
 * Pages are counted in events; a long conversation opens on its tail and loads the rest on request.
 */
export const readPage = (file: string, before?: string, pageSize = 200): Page => {
  const all: Record<string, unknown>[] = []
  // The model: the last answer's signature, and the CLI's own record of the model id, which alone
  // carries a context-window label such as [1m] (see modelIdentity in ClaudeHistory.kt).
  let signature = ''
  let identity = ''
  // The turns a rewind dropped stay in the file; replayed, they would come back on screen.
  for (const line of aliveLines(fs.readFileSync(file, 'utf8').split('\n'))) {
    if (line.includes('"type":"assistant"')) {
      const model = /"model":"([^"]+)"/.exec(line)?.[1]
      if (model && !model.startsWith('<')) signature = model
    } else if (line.includes('"type":"attachment"') && line.includes('"modelId"')) {
      try {
        const { attachment } = JSON.parse(line) as {
          attachment?: { type?: string; identity?: { modelId?: string } }
        }
        if (attachment?.type === 'model' && attachment.identity?.modelId) identity = String(attachment.identity.modelId)
      } catch {
        // Not a model record after all.
      }
    }
    const event = replayEvent(line)
    if (event) all.push(event)
  }
  const bare = (id: string): string => id.replace(/\[[^\]]*\]$/, '')
  const model = !signature ? identity : !identity ? signature : bare(identity) === signature ? identity : signature
  let end = all.length
  if (before) {
    const index = all.findIndex((event) => event.uuid === before)
    if (index >= 0) end = index
  }
  const start = Math.max(0, end - pageSize)
  const events = all.slice(start, end)
  const cursor = start > 0 && typeof events[0]?.uuid === 'string' ? events[0].uuid : undefined
  return { events, cursor, model }
}

/** Moves a conversation's transcript (and the folder of the same name beside it) to the trash. */
export const conversationFiles = (workingDirectory: string, id: string): string[] => {
  // Only a plain id: nothing in it may climb out of the folder.
  if (!/^[A-Za-z0-9_-]+$/.test(id)) return []
  const file = transcriptFile(workingDirectory, id)
  if (!file) return []
  const beside = path.join(path.dirname(file), id)
  return fs.existsSync(beside) ? [file, beside] : [file]
}
