import * as fs from 'node:fs'
import * as path from 'node:path'
import type { SettledFile } from './TurnFootprint'

/**
 * The `files_settled` lines of past turns, so a conversation played again lists what its turns did to the files
 * as it did live (see TurnFootprint.ts). The CLI's transcript keeps no such line, and no result either: a turn
 * ends, for the page, at the person's next message (see addReplayedPrompt), so that is where its line goes back.
 *
 * One file per turn, named by the uuid of the message that opened it - the CLI keeps that uuid on the line, and the
 * line travels with --resume and with forks. Under `<accountsDir>/footprints/<project key>/`.
 */
export const MAX_FOOTPRINT_BYTES = 2 * 1024 * 1024
export const FOOTPRINT_DAYS = 60

const TURN = /^[A-Za-z0-9-]{8,64}$/

type Event = Record<string, unknown>

const hasText = (content: unknown): boolean =>
  typeof content === 'string' ? content.trim() !== '' : Array.isArray(content) && content.some((block) => (block as { type?: unknown })?.type === 'text')

/** A message of the person's: what closes the turn before it in a replay. */
export const isPrompt = (event: Event): boolean =>
  event.type === 'user' &&
  !event.isMeta &&
  !event.parent_tool_use_id &&
  !(event.origin as { kind?: unknown } | undefined)?.kind &&
  hasText((event.message as { content?: unknown } | undefined)?.content)

/**
 * Which of [turns] a transcript in [dirs] still holds: a fork carries its source's messages under the same
 * uuids, so their footprints are its own too.
 */
export const turnsHeld = (dirs: string[], turns: string[]): Set<string> => {
  const held = new Set<string>()
  if (turns.length === 0) return held
  for (const dir of dirs) {
    let names: string[]
    try {
      names = fs.readdirSync(dir).filter((name) => name.endsWith('.jsonl'))
    } catch {
      continue
    }
    for (const name of names) {
      let text: string
      try {
        text = fs.readFileSync(path.join(dir, name), 'utf8')
      } catch {
        continue
      }
      for (const turn of turns) if (!held.has(turn) && text.includes(`"uuid":"${turn}"`)) held.add(turn)
      if (held.size === turns.length) return held
    }
  }
  return held
}

export class Footprints {
  constructor(private readonly dir: string) {}

  private fileOf(turn: string): string | undefined {
    return TURN.test(turn) ? path.join(this.dir, `${turn}.json`) : undefined
  }

  /** Past [MAX_FOOTPRINT_BYTES] the figures stay and the edits go: the list without its revert buttons. */
  keep(turn: string, files: SettledFile[]): void {
    const file = this.fileOf(turn)
    if (!file || files.length === 0) return
    let text = JSON.stringify({ turn, files })
    if (text.length > MAX_FOOTPRINT_BYTES) {
      text = JSON.stringify({ turn, files }, (key, value: unknown) => (key === 'edits' ? undefined : value))
    }
    try {
      fs.mkdirSync(this.dir, { recursive: true })
      fs.writeFileSync(file, text)
    } catch {
      // A footprint is a comfort: a replay without it lists what the edit calls said.
    }
  }

  read(turn: string): SettledFile[] | undefined {
    const file = this.fileOf(turn)
    if (!file) return undefined
    try {
      const { files } = JSON.parse(fs.readFileSync(file, 'utf8')) as { files?: unknown }
      return Array.isArray(files) && files.length > 0 ? (files as SettledFile[]) : undefined
    } catch {
      return undefined
    }
  }

  /** [events] with each kept turn's line put back before the person's next message, or at the end. */
  withFootprints(events: Event[]): Event[] {
    const out: Event[] = []
    let pending: Event | undefined
    for (const event of events) {
      if (isPrompt(event)) {
        if (pending) out.push(pending)
        const turn = typeof event.uuid === 'string' ? event.uuid : ''
        const files = turn ? this.read(turn) : undefined
        pending = files ? { type: 'files_settled', turn, files } : undefined
      }
      out.push(event)
    }
    if (pending) out.push(pending)
    return out
  }

  forget(turns: Iterable<string>): void {
    for (const turn of turns) {
      const file = this.fileOf(turn)
      if (file) fs.rmSync(file, { force: true })
    }
  }

  /** Footprints older than [FOOTPRINT_DAYS]: their transcripts are as good as gone. */
  prune(now = Date.now()): void {
    let names: string[]
    try {
      names = fs.readdirSync(this.dir)
    } catch {
      return
    }
    for (const name of names) {
      const file = path.join(this.dir, name)
      try {
        if (now - fs.statSync(file).mtimeMs > FOOTPRINT_DAYS * 24 * 3_600_000) fs.rmSync(file, { force: true })
      } catch {
        // Gone already.
      }
    }
  }
}
