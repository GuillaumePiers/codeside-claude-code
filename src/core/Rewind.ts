import * as os from 'node:os'

/**
 * Cutting a conversation back to one of the person's messages, and putting the files back - `/rewind` in
 * a terminal. Ported from Rewind.kt and TranscriptRewinds.kt.
 *
 * Two control requests of the CLI do it (recorded on 2.1.280 in the original):
 * - `rewind_conversation` with `target_message_uuid` drops that message and everything after it, and
 *   answers `{rewound: true, prefillText}`; refused, it still answers with success, as
 *   `{rewound: false, reason, error}`. `last_seen_user_message_uuid` lets a later message the client has
 *   seen be cut too; `interrupt_if_running` stops a turn in the same breath, and no `result` comes for it.
 * - `rewind_files` with `user_message_id` puts back every file the agent's file tools touched since; with
 *   `dry_run` it only says which. It works only for a process started with file checkpointing on.
 *
 * The CLI cuts without rewriting the transcript: it appends a `last-prompt` line marked `"rewound":true`
 * and the next message hangs off the line before the dropped one. Anything reading the file line by line
 * (the history, a replay) has to leave the cut lines out - see [cutLines].
 */
export type Refusal = 'busy' | 'gone' | 'moved' | 'midCall' | 'notSaved' | 'code' | 'unsupported' | 'noProcess' | 'ended' | 'other'

export const refusalOf = (reason: string | undefined): Refusal => {
  switch (reason) {
    case 'turn_running':
    case 'prompt_pending':
    case 'commands_queued':
    case 'state_changed':
      return 'busy'
    case 'target_not_found':
      return 'gone'
    case 'stale_target':
    case 'unseen_later_turn':
      return 'moved'
    case 'target_splits_tool_call':
    case 'poll_tool_result_target':
    case 'delivered_poll_events_in_range':
      return 'midCall'
    case 'persist_failed':
      return 'notSaved'
    default:
      return 'other'
  }
}

/** An error of the control channel rather than a refusal in the answer's body. */
export const refusalOfError = (error: string, ended = false): Refusal => {
  if (ended) return error === 'no live session' ? 'noProcess' : 'ended'
  return /unknown|unsupported/i.test(error) ? 'unsupported' : 'other'
}

/** A message written into a running turn sits unread in the CLI, and it will not cut under it until the turn stops. */
export const waitsOnUnread = (response: Record<string, unknown>): boolean =>
  response.reason === 'commands_queued' || response.reason === 'prompt_pending'

export type Code =
  | { state: 'ready'; files: string[]; count: number; insertions: number; deletions: number }
  | { state: 'none' | 'off' | 'notTracked' | 'noCheckpoint' }
  | { state: 'unavailable'; detail?: string }

/** A `rewind_files` answer with `dry_run`. */
export const codeOf = (response: Record<string, unknown>): Code => {
  if (response.canRewind !== true) {
    const error = typeof response.error === 'string' ? response.error : ''
    if (error.startsWith('File rewinding is not enabled')) return { state: 'notTracked' }
    if (error.startsWith('No file checkpoint found')) return { state: 'noCheckpoint' }
    return { state: 'unavailable', detail: error }
  }
  const files = (Array.isArray(response.filesChanged) ? response.filesChanged : []).filter(
    (file): file is string => typeof file === 'string' && file.trim() !== '',
  )
  if (files.length === 0) return { state: 'none' }
  const num = (value: unknown): number => (typeof value === 'number' ? value : 0)
  return { state: 'ready', files, count: files.length, insertions: num(response.insertions), deletions: num(response.deletions) }
}

export const codeOfError = (error: string, ended = false): Code =>
  refusalOfError(error, ended) === 'unsupported' ? { state: 'notTracked' } : { state: 'unavailable', detail: error }

/** Why the code cannot be put back, as the preview's own state name, or the CLI's words. */
export const detailOf = (code: Code): string => (code.state === 'unavailable' ? (code.detail ?? '') : code.state === 'ready' ? '' : code.state)

/** How many paths the preview carries at most: the dialog shows a handful and the count. */
export const MAX_FILES_LISTED = 40

/** The preview's files said from the project, or from "~" past it, and no more of them than the dialog shows. */
export const forPreview = (code: Code, root: string, home = os.homedir()): Code => {
  if (code.state !== 'ready') return code
  const inside = (file: string, folder: string): string | undefined => {
    const base = folder.replace(/\\/g, '/').replace(/\/+$/, '')
    const plain = file.replace(/\\/g, '/')
    if (!base || plain.length <= base.length + 1 || plain[base.length] !== '/') return undefined
    const caseless = /^[A-Za-z]:/.test(base)
    const head = plain.slice(0, base.length)
    if (caseless ? head.toLowerCase() !== base.toLowerCase() : head !== base) return undefined
    return file.slice(base.length + 1)
  }
  const files = code.files.map((file) => {
    const own = inside(file, root)
    if (own !== undefined) return own
    const rest = inside(file, home)
    return rest !== undefined ? `~/${rest}` : file
  })
  return { ...code, files: files.slice(0, MAX_FILES_LISTED) }
}

export const isUuid = (text: unknown): text is string =>
  typeof text === 'string' && /^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/.test(text)

// --- Which transcript lines a rewind took out ---------------------------------------------

const PARENT_KEY = '{"parentUuid":'
const REWOUND = '"rewound":true'
const LAST_PROMPT = '"type":"last-prompt"'
const MESSAGE = '"type":"user"'
const REPLY = '"type":"assistant"'

const uuidOf = (line: string): string | undefined => line.match(/"uuid":"([^"]+)"/)?.[1]
const parentOf = (line: string): string | undefined =>
  line.startsWith(PARENT_KEY) ? line.match(/^\{"parentUuid":"([^"]*)"/)?.[1] || undefined : undefined
const leafOf = (line: string): string | undefined => line.match(/"leafUuid":"([^"]+)"/)?.[1]

/**
 * The positions of the lines a rewind cut, counted over every line of the file; undefined when nothing
 * was ever rewound. A mark takes out the chain's lines between the point the conversation went on from
 * and the mark itself - not the lines off the chain (a title, a note of the queue), which the CLI keeps
 * reading - and whatever hangs off a cut line, wherever it was written.
 */
export const cutLines = (lines: string[]): Set<number> | undefined => {
  if (!lines.some((line) => line.includes(REWOUND) && line.includes(LAST_PROMPT))) return undefined
  const position = new Map<string, number>()
  const parents: (number | undefined)[] = []
  const messages = new Set<number>()
  const chain = new Set<number>()
  const markers: { index: number; leaf?: string }[] = []
  lines.forEach((line, index) => {
    const uuid = uuidOf(line)
    if (uuid && !position.has(uuid)) position.set(uuid, index)
    const parent = parentOf(line)
    parents.push(parent !== undefined ? position.get(parent) : undefined)
    if (line.includes(MESSAGE) || line.includes(REPLY)) messages.add(index)
    if (line.startsWith(PARENT_KEY)) chain.add(index)
    if (line.includes(REWOUND) && line.includes(LAST_PROMPT)) markers.push({ index, leaf: leafOf(line) })
  })

  const cut = new Set<number>()
  markers.forEach((marker, at) => {
    let leaf: number
    if (marker.leaf === undefined) leaf = -1
    else {
      const found = position.get(marker.leaf)
      if (found === undefined) return
      leaf = found
    }
    let ceiling = marker.index
    for (let i = leaf + 1; i < marker.index; i++) {
      if (messages.has(i)) {
        ceiling = i
        break
      }
    }
    const next = markers[at + 1]?.index ?? lines.length
    let resumed = leaf
    for (let line = marker.index + 1; line < next; line++) {
      const from = parents[line]
      if (from === undefined) continue
      if (from >= leaf && from < ceiling) {
        resumed = from
        break
      }
    }
    for (let i = resumed + 1; i < marker.index; i++) if (chain.has(i)) cut.add(i)
  })
  for (let index = 0; index < lines.length; index++) {
    if (cut.has(index)) continue
    const from = parents[index]
    if (from !== undefined && from < index && cut.has(from)) cut.add(index)
  }
  return cut.size > 0 ? cut : undefined
}

/** The lines still part of the conversation. */
export const aliveLines = (lines: string[]): string[] => {
  const cut = cutLines(lines)
  return cut ? lines.filter((_, index) => !cut.has(index)) : lines
}
