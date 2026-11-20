import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { firstText, projectDirectories } from '../History'
import { cutLines } from '../Rewind'
import { type Found, type SearchOptions, TextIndex } from './TextIndex'
import { type IndexedMessage, type Speaker, commandTitle, isCommand, messageOf } from './TranscriptText'

/** The shape of the copy on disk; a change here rebuilds every project's copy from the transcripts. */
export const FORMAT = 2
export const MANIFEST_FILE = 'manifest.json'
export const CORPUS_DIR = 'corpus'
export const SESSIONS_FILE = 'sessions.txt'
/** How long a refresh is trusted for - a search that answers as one types asks many times a second. */
export const REFRESH_INTERVAL_MS = 1_500
const CHUNK_BYTES = 1 << 18
const NEWLINE = 0x0a

const REWOUND = '"rewound":true'
const LAST_PROMPT = '"type":"last-prompt"'
const AI_TITLE = '"type":"ai-title"'
const CUSTOM_TITLE = '"type":"custom-title"'
const UUID = /"uuid":"([^"]+)"/

export type TitleSource = 'user' | 'llm' | 'heuristic'

/** What was known about a transcript file when its words were last taken. */
interface Seen {
  size: number
  modified: number
  offset: number
}

const NONE: Seen = { size: 0, modified: 0, offset: 0 }

class Conversation {
  messages: IndexedMessage[] = []
  aiTitle?: string
  customTitle?: string
  firstText = ''
  fallbackCommand = ''
  seen: Seen = NONE
  /** How far the copy on disk reaches - behind [seen] while a write has failed. */
  kept: Seen = NONE
  /** The copy on disk is behind the words in memory and is rewritten whole next time. */
  stale = false
  /** The reading under way met a rewind's mark: the cut turns come out once it is done. */
  rewound = false
  /** The index's version this conversation was last written into the model's corpus at. */
  corpusVersion = -1

  constructor(readonly id: string) {}

  get title(): string {
    return this.customTitle ?? (this.aiTitle?.trim() ? this.aiTitle : undefined) ?? (this.firstText || this.fallbackCommand || 'untitled')
  }

  get titleSource(): TitleSource {
    return this.customTitle !== undefined ? 'user' : this.aiTitle?.trim() ? 'llm' : 'heuristic'
  }
}

const SPEAKERS: readonly Speaker[] = ['you', 'claude']

/** The transcripts a search may reach: the project's top-level conversations, one file each. */
export const transcriptsOf = (workingDirectory: string): string[] => {
  const seen = new Set<string>()
  const files: string[] = []
  for (const dir of projectDirectories(workingDirectory)) {
    let names: string[]
    try {
      names = fs.readdirSync(dir)
    } catch {
      continue
    }
    for (const name of names) {
      if (!name.endsWith('.jsonl') || seen.has(name)) continue
      seen.add(name)
      files.push(path.join(dir, name))
    }
  }
  return files
}

/**
 * Everything one project's conversations said, kept where a search reaches it in a moment. Ported from
 * SearchIndex.kt.
 *
 * The words are taken out of the transcripts once and kept: in memory for the search, and on disk (when
 * [directory] is given) so the next start does not read the transcripts again. A transcript only grows,
 * so a file that grew is read from where the last reading stopped. The copy on disk is a cache: one that
 * cannot be read is rebuilt from the transcripts.
 */
export class SearchIndex {
  private readonly conversations = new Map<string, Conversation>()
  private index?: TextIndex
  private loaded = false
  private lastRefresh = Number.NEGATIVE_INFINITY
  private running?: Promise<boolean>
  /** The manifest owes the disk a write that no change of the index called for. */
  private manifestDue = false
  /** Moves on every change, so the corpus knows what is current. */
  private version = 0

  constructor(
    /** Where the copy lives; memory only when undefined. */
    private readonly directory: string | undefined,
    /** The transcripts, asked for afresh on every refresh: a new conversation is a new file. */
    private readonly transcripts: () => string[],
    private readonly log: (line: string) => void = () => {},
  ) {}

  /** How many messages the index holds. */
  get size(): number {
    this.load()
    let total = 0
    for (const conversation of this.conversations.values()) total += conversation.messages.length
    return total
  }

  /**
   * Bring the index up to date with the transcripts; resolves to whether anything changed. Not more often
   * than [REFRESH_INTERVAL_MS] unless forced. A refresh under way is shared rather than doubled.
   */
  refresh({ force = false, now = Date.now() }: { force?: boolean; now?: number } = {}): Promise<boolean> {
    if (this.running) return this.running
    this.load()
    if (!force && now - this.lastRefresh < REFRESH_INTERVAL_MS) return Promise.resolve(false)
    this.lastRefresh = now
    this.running = this.update().finally(() => {
      this.running = undefined
    })
    return this.running
  }

  search(query: string, options: SearchOptions = {}): Found {
    this.load()
    this.index ??= new TextIndex([...this.conversations.values()].flatMap((conversation) => conversation.messages))
    return this.index.search(query, options)
  }

  /** One message by its names. */
  lookup(conversation: string, uuid: string): IndexedMessage | undefined {
    this.load()
    return this.conversations.get(conversation)?.messages.find((message) => message.uuid === uuid)
  }

  titleOf(conversation: string): string {
    this.load()
    return this.conversations.get(conversation)?.title ?? 'untitled'
  }

  titleSourceOf(conversation: string): TitleSource {
    this.load()
    return this.conversations.get(conversation)?.titleSource ?? 'heuristic'
  }

  messagesIn(conversation: string): number {
    this.load()
    return this.conversations.get(conversation)?.messages.length ?? 0
  }

  /**
   * The conversations as plain text for the model to search: one file per conversation, each message
   * under a `## <uuid> <time> <you|claude>` header, and a list of them all. Only what changed since the
   * last write is written again; a conversation gone from the transcripts leaves the folder too.
   */
  corpus(): string {
    this.load()
    const folder = path.join(this.directory ?? path.join(os.tmpdir(), 'codeside-search'), CORPUS_DIR)
    fs.mkdirSync(folder, { recursive: true })
    const wanted = new Set<string>([SESSIONS_FILE])
    for (const conversation of this.conversations.values()) {
      const name = `${conversation.id}.txt`
      wanted.add(name)
      if (conversation.corpusVersion === this.version && fs.existsSync(path.join(folder, name))) continue
      writeAtomically(path.join(folder, name), corpusText(conversation))
      conversation.corpusVersion = this.version
    }
    writeAtomically(path.join(folder, SESSIONS_FILE), this.sessionsText())
    for (const name of fs.readdirSync(folder)) if (!wanted.has(name)) fs.rmSync(path.join(folder, name), { force: true })
    return folder
  }

  private sessionsText(): string {
    const lines = [
      '# One line per conversation: id | first message .. last message | messages | title',
      '# Every conversation is in <id>.txt; there each message starts with a header line: ## <uuid> <time> <you|claude>',
    ]
    const conversations = [...this.conversations.values()]
      .filter((conversation) => conversation.messages.length > 0)
      .sort((a, b) => b.messages[b.messages.length - 1].at - a.messages[a.messages.length - 1].at)
    for (const conversation of conversations) {
      const first = conversation.messages[0]
      const last = conversation.messages[conversation.messages.length - 1]
      lines.push(
        `${conversation.id} | ${localTime(first.at)} .. ${localTime(last.at)} | ${conversation.messages.length} | ${conversation.title.replace(/\n/g, ' ')}`,
      )
    }
    return `${lines.join('\n')}\n`
  }

  private async update(): Promise<boolean> {
    let changed = false
    const present = new Set<string>()

    for (const file of this.transcripts()) {
      const id = path.basename(file, '.jsonl')
      let stat: fs.Stats
      try {
        stat = await fs.promises.stat(file)
      } catch {
        continue
      }
      present.add(id)
      const size = stat.size
      const modified = Math.round(stat.mtimeMs)
      const known = this.conversations.get(id)
      if (known && known.seen.size === size && known.seen.modified === modified) {
        // Nothing new in the transcript, but the copy on disk may still owe it a write.
        if (known.stale && this.keep(known)) this.manifestDue = true
        continue
      }

      const target = known ?? new Conversation(id)
      if (!known) this.conversations.set(id, target)
      // The file only ever grows; when it did not, something rewrote it and it is read afresh.
      const appended = known !== undefined && size >= known.seen.offset && known.seen.offset > 0
      if (!appended) {
        target.messages = []
        target.aiTitle = undefined
        target.customTitle = undefined
        target.firstText = ''
        target.fallbackCommand = ''
      }

      const from = appended ? target.seen.offset : 0
      let consumed = from
      try {
        consumed = await this.read(file, from, target)
      } catch (error) {
        this.log(`search: could not read the transcript ${id}: ${String(error)}`)
      }
      target.seen = { size, modified, offset: consumed }
      if (!appended) target.stale = true

      // The turns a rewind took out stay in the file; a search must not find them.
      if (target.rewound) {
        target.rewound = false
        const cut = await this.cutUuids(file)
        const before = target.messages.length
        if (cut.size > 0) target.messages = target.messages.filter((message) => !cut.has(message.uuid))
        if (target.messages.length !== before) target.stale = true
      }
      this.keep(target)
      changed = true
    }

    for (const id of [...this.conversations.keys()]) {
      if (present.has(id)) continue
      this.conversations.delete(id)
      if (this.directory) fs.rmSync(this.messagesFile(id), { force: true })
      changed = true
    }

    if (changed) {
      this.index = undefined
      this.version += 1
    }
    if (changed || this.manifestDue) {
      this.manifestDue = false
      try {
        this.storeManifest()
      } catch (error) {
        this.log(`search: could not write the manifest: ${String(error)}`)
      }
    }
    return changed
  }

  /** Read [file] from byte [from] and return where the last complete line ended: a half-written line waits. */
  private async read(file: string, from: number, into: Conversation): Promise<number> {
    const handle = await fs.promises.open(file, 'r')
    let consumed = from
    try {
      const chunk = Buffer.alloc(CHUNK_BYTES)
      let pending: Buffer[] = []
      let position = from
      for (;;) {
        const { bytesRead } = await handle.read(chunk, 0, CHUNK_BYTES, position)
        if (bytesRead === 0) break
        position += bytesRead
        let start = 0
        for (;;) {
          const at = chunk.indexOf(NEWLINE, start)
          if (at < 0 || at >= bytesRead) break
          const piece = chunk.subarray(start, at)
          const line = pending.length > 0 ? Buffer.concat([...pending, piece]) : piece
          pending = []
          consumed += line.length + 1
          this.take(into, line.toString('utf8'))
          start = at + 1
        }
        if (start < bytesRead) pending.push(Buffer.from(chunk.subarray(start, bytesRead)))
      }
    } finally {
      await handle.close()
    }
    return consumed
  }

  /** One transcript line into the conversation: a rewind's mark, a title, a message, or nothing. */
  private take(conversation: Conversation, line: string): void {
    if (line.includes(REWOUND) && line.includes(LAST_PROMPT)) {
      conversation.rewound = true
      return
    }
    if (line.includes(AI_TITLE) || line.includes(CUSTOM_TITLE)) {
      let payload: { type?: unknown; aiTitle?: unknown; customTitle?: unknown }
      try {
        payload = JSON.parse(line) as typeof payload
      } catch {
        return
      }
      // The last name seen stands; an empty one given by the person takes theirs back.
      if (payload.type === 'ai-title' && typeof payload.aiTitle === 'string') conversation.aiTitle = payload.aiTitle
      if (payload.type === 'custom-title' && typeof payload.customTitle === 'string') {
        conversation.customTitle = payload.customTitle.trim() || undefined
      }
      if (payload.type === 'ai-title' || payload.type === 'custom-title') return
    }

    const message = messageOf(conversation.id, line)
    if (!message) return
    conversation.messages.push(message)

    // The title, by the history's rule: the person's first words, or the first command when there were none.
    if (message.speaker !== 'you' || conversation.firstText) return
    let payload: Record<string, unknown>
    try {
      payload = JSON.parse(line) as Record<string, unknown>
    } catch {
      return
    }
    const content = (payload.message as Record<string, unknown> | undefined)?.content
    if (typeof content === 'string' && isCommand(content)) {
      if (!conversation.fallbackCommand) conversation.fallbackCommand = commandTitle(content.trim())
      return
    }
    conversation.firstText = firstText(payload)
  }

  private async cutUuids(file: string): Promise<Set<string>> {
    const uuids = new Set<string>()
    try {
      const lines = (await fs.promises.readFile(file, 'utf8')).split('\n')
      for (const index of cutLines(lines) ?? []) {
        const uuid = lines[index]?.match(UUID)?.[1]
        if (uuid) uuids.add(uuid)
      }
    } catch (error) {
      this.log(`search: could not read the rewinds of ${file}: ${String(error)}`)
    }
    return uuids
  }

  // --- The copy on disk -------------------------------------------------------------

  /** Write the conversation's words to the copy, and only then say the copy has them. */
  private keep(conversation: Conversation): boolean {
    if (!this.directory) {
      conversation.stale = false
      conversation.kept = conversation.seen
      return true
    }
    try {
      this.store(conversation, conversation.stale)
      conversation.stale = false
      conversation.kept = conversation.seen
      return true
    } catch (error) {
      this.log(`search: could not keep the index of ${conversation.id}: ${String(error)}`)
      conversation.stale = true
      return false
    }
  }

  private load(): void {
    if (this.loaded) return
    this.loaded = true
    if (!this.directory) return
    let manifest: Record<string, Record<string, unknown>> | undefined
    try {
      const root = JSON.parse(fs.readFileSync(path.join(this.directory, MANIFEST_FILE), 'utf8')) as {
        format?: unknown
        files?: Record<string, Record<string, unknown>>
      }
      if (root.format === FORMAT && root.files && typeof root.files === 'object') manifest = root.files
    } catch {
      // No copy yet, or one that cannot be read: rebuilt from the transcripts.
    }
    if (!manifest) return

    const num = (value: unknown): number => (typeof value === 'number' && Number.isFinite(value) ? value : 0)
    const text = (value: unknown): string | undefined => (typeof value === 'string' ? value : undefined)
    for (const [id, entry] of Object.entries(manifest)) {
      const conversation = new Conversation(id)
      const seen = { size: num(entry.size), modified: num(entry.modified), offset: num(entry.offset) }
      conversation.seen = seen
      conversation.kept = seen
      conversation.aiTitle = text(entry.aiTitle)
      conversation.customTitle = text(entry.customTitle)
      conversation.firstText = text(entry.firstText) ?? ''
      conversation.fallbackCommand = text(entry.fallbackCommand) ?? ''
      const file = this.messagesFile(id)
      try {
        for (const line of fs.readFileSync(file, 'utf8').split('\n')) {
          const message = decodeMessage(id, line)
          if (message) conversation.messages.push(message)
        }
      } catch {
        // Read again from the transcript, which is what a cache is for.
        conversation.messages = []
        conversation.seen = NONE
        conversation.kept = NONE
      }
      this.conversations.set(id, conversation)
    }
  }

  private storeManifest(): void {
    if (!this.directory) return
    const files: Record<string, unknown> = {}
    for (const conversation of this.conversations.values()) {
      // How far the copy on disk reaches, not how far the reading did.
      files[conversation.id] = {
        ...conversation.kept,
        ...(conversation.aiTitle !== undefined ? { aiTitle: conversation.aiTitle } : {}),
        ...(conversation.customTitle !== undefined ? { customTitle: conversation.customTitle } : {}),
        ...(conversation.firstText ? { firstText: conversation.firstText } : {}),
        ...(conversation.fallbackCommand ? { fallbackCommand: conversation.fallbackCommand } : {}),
      }
    }
    writeAtomically(path.join(this.directory, MANIFEST_FILE), JSON.stringify({ format: FORMAT, files }))
  }

  /** The conversation's messages on disk - whole when [rewrite], else only what the last reading added. */
  private store(conversation: Conversation, rewrite: boolean): void {
    const file = this.messagesFile(conversation.id)
    if (rewrite || !fs.existsSync(file)) {
      writeAtomically(file, conversation.messages.map((message) => `${encodeMessage(message)}\n`).join(''))
      return
    }
    const known = countLines(fs.readFileSync(file, 'utf8'))
    const tail = conversation.messages.slice(Math.min(known, conversation.messages.length))
    if (tail.length === 0) return
    fs.appendFileSync(file, tail.map((message) => `${encodeMessage(message)}\n`).join(''))
  }

  private messagesFile(id: string): string {
    return path.join(this.directory ?? '', `${id}.jsonl`)
  }
}

const instant = (at: number): string => (at > 0 ? new Date(at).toISOString().replace(/\.000Z$/, 'Z') : '-')

const pad = (n: number): string => String(n).padStart(2, '0')

/** yyyy-MM-dd HH:mm in the machine's own time zone, as the person remembers when something was said. */
const localTime = (at: number): string => {
  if (at <= 0) return '-'
  const d = new Date(at)
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`
}

const corpusText = (conversation: Conversation): string => {
  let text = `# ${conversation.title}\n# conversation ${conversation.id}\n`
  for (const message of conversation.messages) text += `\n## ${message.uuid} ${instant(message.at)} ${message.speaker}\n${message.text}\n`
  return text
}

const countLines = (text: string): number => {
  let count = 0
  for (let index = text.indexOf('\n'); index >= 0; index = text.indexOf('\n', index + 1)) count += 1
  return count
}

const encodeMessage = (message: IndexedMessage): string =>
  JSON.stringify({ u: message.uuid, t: message.at, s: message.speaker, x: message.text })

const decodeMessage = (conversation: string, line: string): IndexedMessage | undefined => {
  if (!line) return undefined
  let entry: { u?: unknown; t?: unknown; s?: unknown; x?: unknown }
  try {
    entry = JSON.parse(line) as typeof entry
  } catch {
    return undefined
  }
  const speaker = SPEAKERS.find((s) => s === entry.s)
  if (typeof entry.u !== 'string' || !speaker || typeof entry.x !== 'string') return undefined
  return { conversation, uuid: entry.u, at: typeof entry.t === 'number' ? entry.t : 0, speaker, text: entry.x }
}

const writeAtomically = (file: string, text: string): void => {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const temporary = `${file}.tmp`
  fs.writeFileSync(temporary, text)
  fs.renameSync(temporary, file)
}
