import { createHash } from 'node:crypto'
import * as fs from 'node:fs'
import * as path from 'node:path'
import * as readline from 'node:readline'
import { type StatsLedger } from './StatsLedger'
import { type TokenProject, emptyTokenHome, localDate, recordHours, recordProjects } from './StatsData'

/**
 * The tokens Claude spent, by the hour, read out of the CLI's transcripts into the book. Ported from
 * TranscriptTokens.kt and ClaudeTokenUsage.kt.
 *
 * The transcripts rather than the turns the panel sees: a turn's result leaves out its subagents, which
 * keep transcripts of their own. Kept in the book because the CLI deletes transcripts after a month.
 * After the first reading, only the files changed since the last one (less [SLACK_MS]) are opened.
 *
 * One answer appears many times over (a line per streamed block, copies across resumes), so answers are
 * deduplicated by message id and request id, keeping the earliest time and the largest usage.
 */
export const SLACK_MS = 2 * 24 * 60 * 60 * 1000

const HOUR_MS = 60 * 60 * 1000
const MAX_DEPTH = 8

const digest = (text: string): string => createHash('sha256').update(text, 'utf8').digest('base64url')

/** A project's key in the book: the same path always gives the same key, which names no path. */
export const projectKeyOf = (folder: string): string => `p-${digest(folder.replace(/\\/g, '/')).slice(0, 16)}`

/** A file's or a folder's short hash, enough to tell them apart within a day. */
export const hashOf = (text: string): string => digest(text).slice(0, 12)

interface Answer {
  at: number
  tokens: number
  directory: string
}

export interface Reading {
  /** Hour since the epoch -> tokens, every directory together. */
  hours: Map<number, number>
  /** Directory the CLI worked in -> hour -> tokens. */
  directories: Map<string, Map<number, number>>
}

const transcriptsUnder = async (root: string, since: number): Promise<string[]> => {
  const found: { file: string; size: number }[] = []
  const walk = async (dir: string, depth: number): Promise<void> => {
    if (depth > MAX_DEPTH) return
    let entries: fs.Dirent[]
    try {
      entries = await fs.promises.readdir(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) await walk(full, depth + 1)
      else if (entry.isFile() && entry.name.endsWith('.jsonl')) {
        try {
          const stat = await fs.promises.stat(full)
          if (stat.mtimeMs >= since) found.push({ file: full, size: stat.size })
        } catch {
          // Gone since the listing.
        }
      }
    }
  }
  await walk(root, 0)
  return found.sort((a, b) => b.size - a.size).map((entry) => entry.file)
}

const usageField = (usage: Record<string, unknown>, name: string): number => {
  const value = Number(usage[name])
  return Number.isFinite(value) ? value : 0
}

const scanFile = async (file: string, answers: Map<string, Answer>): Promise<void> => {
  const lines = readline.createInterface({ input: fs.createReadStream(file, { encoding: 'utf8' }), crlfDelay: Infinity })
  for await (const line of lines) {
    // Most of a transcript's bytes are tool output; only an answer carries a usage.
    if (!line.startsWith('{') || !line.includes('"usage"')) continue
    let payload: Record<string, unknown>
    try {
      payload = JSON.parse(line) as Record<string, unknown>
    } catch {
      continue
    }
    const message = payload.message as Record<string, unknown> | undefined
    const usage = message?.usage as Record<string, unknown> | undefined
    if (!usage || typeof payload.timestamp !== 'string') continue
    const at = Date.parse(payload.timestamp)
    if (!Number.isFinite(at)) continue
    const tokens =
      usageField(usage, 'input_tokens') +
      usageField(usage, 'output_tokens') +
      usageField(usage, 'cache_creation_input_tokens') +
      usageField(usage, 'cache_read_input_tokens')
    if (tokens <= 0) continue
    const key = `${typeof message?.id === 'string' ? message.id : ''}\u0000${typeof payload.requestId === 'string' ? payload.requestId : ''}`
    const answer = { at, tokens, directory: typeof payload.cwd === 'string' ? payload.cwd : '' }
    const known = answers.get(key)
    if (!known) {
      answers.set(key, answer)
      continue
    }
    // The earliest copy keeps the time and the directory (the smaller name on a tie); the largest usage wins.
    const first = known.at !== answer.at ? (known.at < answer.at ? known : answer) : known.directory <= answer.directory ? known : answer
    answers.set(key, { at: first.at, tokens: Math.max(known.tokens, answer.tokens), directory: first.directory })
  }
}

/** Every transcript under `root` changed at or after `since`, by the hour and by the directory. */
export const readTranscripts = async (root: string, since: number): Promise<Reading> => {
  const answers = new Map<string, Answer>()
  for (const file of await transcriptsUnder(root, since)) {
    try {
      await scanFile(file, answers)
    } catch {
      // A file that cannot be read is left out; the rest still count.
    }
  }
  const hours = new Map<number, number>()
  const directories = new Map<string, Map<number, number>>()
  for (const answer of answers.values()) {
    const hour = Math.floor(answer.at / HOUR_MS)
    hours.set(hour, (hours.get(hour) ?? 0) + answer.tokens)
    if (answer.directory) {
      let byHour = directories.get(answer.directory)
      if (!byHour) {
        byHour = new Map()
        directories.set(answer.directory, byHour)
      }
      byHour.set(hour, (byHour.get(hour) ?? 0) + answer.tokens)
    }
  }
  return { hours, directories }
}

/**
 * The project a directory the CLI worked in belongs to. The CLI starts in all sorts of places inside a
 * project (a sub-folder, a worktree), so the nearest folder up the path that the book knows as a project
 * takes the tokens; failing that, the repository it sits in (the nearest folder with `.git`), and failing
 * that the directory itself.
 */
export const projectOf = (directory: string, known: Map<string, string>): { key: string; name: string } => {
  const ancestors: string[] = []
  for (let folder = path.resolve(directory); ; folder = path.dirname(folder)) {
    ancestors.push(folder)
    if (path.dirname(folder) === folder) break
  }
  for (const folder of ancestors) {
    const key = projectKeyOf(folder)
    const name = known.get(key)
    if (name !== undefined) return { key, name: name.trim() ? name : path.basename(folder) }
  }
  const repository = ancestors.find((folder) => fs.existsSync(path.join(folder, '.git'))) ?? ancestors[0]
  return { key: projectKeyOf(repository), name: path.basename(repository) || repository }
}

/** One reading at a time; the tab says "counting" while one goes on. */
export class TranscriptTokens {
  private pending = 0
  private current: Promise<number> | undefined

  constructor(
    private readonly ledger: StatsLedger,
    /** The CLI's transcripts folder (~/.claude/projects, or under CLAUDE_CONFIG_DIR). */
    private readonly root: () => string,
    private readonly clock: () => number = Date.now,
  ) {}

  isReading(): boolean {
    return this.pending > 0
  }

  private homeKey(): string {
    return `h-${hashOf(path.resolve(this.root()))}`
  }

  /** A first reading for a book that never had one, started in the background. */
  readIfNever(): void {
    if (this.isReading() || !fs.existsSync(this.root())) return
    if (this.ledger.read((snapshot) => (snapshot.tokens.get(this.homeKey())?.projectsReadAt ?? 0) > 0)) return
    void this.refresh()
  }

  /** Reads what changed into the book; resolves with today's tokens across every project. */
  refresh(): Promise<number> {
    if (this.current) return this.current
    this.pending++
    this.current = this.readInto().finally(() => {
      this.pending--
      this.current = undefined
    })
    return this.current
  }

  private todayTokens(): number {
    const today = localDate(this.clock())
    return this.ledger.read((snapshot) => (snapshot.tokensByDay().get(today) ?? []).reduce((a, b) => a + b, 0))
  }

  private async readInto(): Promise<number> {
    const root = this.root()
    if (!fs.existsSync(root)) return this.todayTokens()
    const home = this.homeKey()
    const now = this.clock()
    const readAt = this.ledger.read((snapshot) => snapshot.tokens.get(home)?.projectsReadAt ?? 0)
    const reading = await readTranscripts(root, readAt === 0 ? 0 : readAt - SLACK_MS)

    const known = this.ledger.read((snapshot) => new Map([...snapshot.projects].map(([key, project]) => [key, project.name])))
    const projects = new Map<string, TokenProject>()
    for (const [directory, hours] of reading.directories) {
      const { key, name } = projectOf(directory, known)
      let project = projects.get(key)
      if (!project) {
        project = { name, hours: new Map() }
        projects.set(key, project)
      }
      for (const [hour, tokens] of hours) project.hours.set(hour, (project.hours.get(hour) ?? 0) + tokens)
    }

    this.ledger.update((snapshot) => {
      let record = snapshot.tokens.get(home)
      if (!record) {
        record = emptyTokenHome()
        snapshot.tokens.set(home, record)
      }
      recordHours(record.hours, reading.hours)
      record.readAt = Math.max(record.readAt, now)
      recordProjects(record, projects, now)
    })
    return this.todayTokens()
  }
}

/** "445.5M": the figure by the input field. */
export const millions = (tokens: number): string => `${(tokens / 1_000_000).toFixed(1)}M`
