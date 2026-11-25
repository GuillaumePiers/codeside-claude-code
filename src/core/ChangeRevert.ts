import * as fs from 'node:fs'
import * as path from 'node:path'

/**
 * Putting back what a turn changed in a file - a row's button on the list of changed files, or "revert
 * all" - and bringing it back again. Ported from ChangeRevert.kt and FileReverts.kt.
 *
 * The page sends each file's edits as the turn made them: a creation, patches (unified-diff hunks), a
 * removal. Undoing walks them backwards and looks for each hunk's lines near where they were written,
 * so a file edited a little since still reverts; one that no longer holds the turn's lines is `changed`
 * and left alone.
 */
export type Edit =
  | { kind: 'create'; content: string }
  | { kind: 'patch'; hunks: { oldStart: number; newStart: number; lines: string[] }[] }
  | { kind: 'remove' }

export type Outcome = 'reverted' | 'restored' | 'changed' | 'missing' | 'failed'

type Result = { text: string } | 'delete' | 'changed'

const CONTEXT = 3
const MAX_FILES = 500
const MAX_EDITS = 500

interface Lines {
  lines: string[]
  endsWithBreak: boolean
}

const linesOf = (text: string): Lines => {
  const plain = text.replace(/\r\n/g, '\n')
  if (!plain) return { lines: [], endsWithBreak: false }
  const ends = plain.endsWith('\n')
  return { lines: (ends ? plain.slice(0, -1) : plain).split('\n'), endsWithBreak: ends }
}

const textOf = (lines: Lines): string => lines.lines.join('\n') + (lines.endsWithBreak && lines.lines.length > 0 ? '\n' : '')

const sameLines = (a: string[], b: string[]): boolean => a.length === b.length && a.every((line, i) => line === b[i])

/** A hunk's two sides, whether either ends without a newline, and whether it reaches the file's top or bottom. */
const sidesOf = (raw: string[]) => {
  const before: string[] = []
  const after: string[] = []
  let beforeEndsBare = false
  let afterEndsBare = false
  let last = ' '
  let lead = 0
  let trail = 0
  let changed = false
  for (const line of raw) {
    // "\ No newline at end of file" is a note about the line above it.
    if (line.startsWith('\\')) {
      if (last === '-' || last === ' ') beforeEndsBare = true
      if (last === '+' || last === ' ') afterEndsBare = true
      continue
    }
    const mark = line[0] ?? ' '
    const body = (line ? line.slice(1) : '').replace(/\r$/, '')
    if (mark === '-') before.push(body)
    else if (mark === '+') after.push(body)
    else {
      before.push(body)
      after.push(body)
    }
    if (mark === '-' || mark === '+') {
      changed = true
      trail = 0
    } else if (changed) trail++
    else lead++
    last = mark
  }
  return { before, after, beforeEndsBare, afterEndsBare, atTop: lead < CONTEXT, atBottom: trail < CONTEXT }
}

const matches = (lines: string[], block: string[], at: number): boolean => block.every((line, i) => lines[at + i] === line)

/** The block nearest where it was written, looking further out on both sides. */
const find = (lines: string[], block: string[], expected: number): number | undefined => {
  const last = lines.length - block.length
  if (last < 0) return undefined
  const start = Math.min(Math.max(expected, 0), last)
  for (let distance = 0; distance <= Math.max(start, last - start); distance++) {
    for (const at of [start - distance, start + distance]) if (at >= 0 && at <= last && matches(lines, block, at)) return at
  }
  return undefined
}

const apply = (text: Lines, edit: Extract<Edit, { kind: 'patch' }>, forward: boolean, anchored: boolean): Lines | undefined => {
  let lines = text.lines
  let endsWithBreak = text.endsWithBreak
  for (const hunk of [...edit.hunks].reverse()) {
    const side = sidesOf(hunk.lines)
    const found = forward ? side.before : side.after
    const put = forward ? side.after : side.before
    const putEndsBare = forward ? side.afterEndsBare : side.beforeEndsBare
    const start = forward ? hunk.oldStart : hunk.newStart
    let at: number | undefined
    if (anchored && side.atTop && side.atBottom) at = sameLines(found, lines) ? 0 : undefined
    else if (anchored && side.atTop) at = found.length <= lines.length && matches(lines, found, 0) ? 0 : undefined
    else if (anchored && side.atBottom) {
      const from = lines.length - found.length
      at = from >= 0 && matches(lines, found, from) ? from : undefined
    } else if (found.length === 0) at = Math.min(Math.max(start, 0), lines.length)
    else at = find(lines, found, start - 1)
    if (at === undefined) return undefined
    const reachesEnd = at + found.length === lines.length
    lines = [...lines.slice(0, at), ...put, ...lines.slice(at + found.length)]
    // Only a hunk that reaches the end of the file says how the file ends.
    if (reachesEnd) endsWithBreak = !putEndsBare
  }
  return { lines, endsWithBreak }
}

const undo = (current: string, edits: Edit[], anchored = false): Result => {
  let text = linesOf(current)
  for (const edit of [...edits].reverse()) {
    if (edit.kind === 'create') return sameLines(text.lines, linesOf(edit.content).lines) ? 'delete' : 'changed'
    // A file stands where the turn removed one: not the turn's to undo.
    if (edit.kind === 'remove') return 'changed'
    const next = apply(text, edit, false, anchored)
    if (!next) return 'changed'
    text = next
  }
  return { text: textOf(text) }
}

const redo = (current: string | undefined, edits: Edit[], anchored = false): Result => {
  const first = edits[0]
  if (!first) return 'changed'
  if (first.kind === 'create' && current !== undefined) {
    const made = redo(undefined, edits, anchored)
    if (typeof made !== 'object') return 'changed'
    return sameLines(linesOf(current).lines, linesOf(made.text).lines) ? { text: current } : 'changed'
  }
  let text: Lines
  if (current !== undefined) text = linesOf(current)
  else if (first.kind === 'create') text = linesOf(first.content)
  else return 'changed'
  for (const edit of current === undefined ? edits.slice(1) : edits) {
    if (edit.kind === 'create') return 'changed'
    if (edit.kind === 'remove') return text.lines.length === 0 ? 'delete' : 'changed'
    const next = apply(text, edit, true, anchored)
    if (!next) return 'changed'
    text = next
  }
  return { text: textOf(text) }
}

/** The turn undone; a file already as it was before the turn counts as reverted. */
export const revert = (current: string, edits: Edit[]): Result => {
  const undone = undo(current, edits)
  if (undone !== 'changed') return undone
  // A created file that is still there is not reverted however it reads: its revert is its absence.
  if (edits[0]?.kind === 'create') return 'changed'
  return typeof redo(current, edits, true) === 'object' ? { text: current } : 'changed'
}

/** The turn made again after an undo; a file already as the turn left it counts as restored. */
export const bringBack = (current: string | undefined, edits: Edit[]): Result => {
  const redone = redo(current, edits)
  if (redone !== 'changed' || current === undefined) return redone
  return undo(current, edits, true) !== 'changed' ? { text: current } : 'changed'
}

const removes = (edits: Edit[]): boolean => edits[edits.length - 1]?.kind === 'remove'

/** What a removed file read before the turn. */
const unremove = (edits: Edit[]): Result => undo('', edits.slice(0, -1))

const read = (file: string): string | undefined => {
  try {
    return fs.statSync(file).isFile() ? fs.readFileSync(file, 'utf8') : undefined
  } catch {
    return undefined
  }
}

/** [text], worked on with bare line breaks, back in the breaks [current] mostly uses. */
const inBreaksOf = (current: string, text: string): string => {
  const windows = current.split('\r\n').length - 1
  const bare = current.split('\n').length - 1 - windows
  return windows > bare ? text.replace(/\r?\n/g, '\r\n') : text
}

const write = (file: string, text: string): void => {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, text)
}

/** One file's edits undone - or, with `restore`, made again - on disk. */
export const applyToFile = (file: string, edits: Edit[], restore: boolean): Outcome => {
  if (!path.isAbsolute(file) || edits.length === 0) return 'failed'
  const done: Outcome = restore ? 'restored' : 'reverted'
  try {
    const current = read(file)
    if (removes(edits)) {
      const was = unremove(edits)
      if (typeof was !== 'object') return 'failed'
      if (current === undefined) {
        if (restore) return 'restored'
        write(file, was.text)
        return 'reverted'
      }
      if (current.replace(/\r\n/g, '\n') !== was.text.replace(/\r\n/g, '\n')) return 'changed'
      if (!restore) return 'reverted'
      fs.rmSync(file)
      return 'restored'
    }
    const created = edits[0]?.kind === 'create'
    if (current === undefined) {
      // A file the turn created and somebody has since removed is already what a revert would make it.
      if (!restore) return created ? 'reverted' : 'missing'
      if (!created) return 'missing'
      const made = redo(undefined, edits)
      if (typeof made !== 'object') return 'changed'
      write(file, made.text)
      return 'restored'
    }
    const result = restore ? bringBack(current, edits) : revert(current, edits)
    if (result === 'changed') return 'changed'
    if (result === 'delete') {
      fs.rmSync(file)
      return done
    }
    const text = inBreaksOf(current, result.text)
    if (text !== current) fs.writeFileSync(file, text)
    return done
  } catch {
    return 'failed'
  }
}

export type BeforeTurn = { text: string; exists: boolean } | 'changed' | 'missing' | 'failed'

/**
 * What a file read before the turn, worked out from the file as it is now, for a diff against it; `exists` says
 * whether there is a file now to set it beside.
 */
export const beforeTurn = (file: string, edits: Edit[]): BeforeTurn => {
  if (!path.isAbsolute(file) || edits.length === 0) return 'failed'
  try {
    const current = read(file)
    if (removes(edits)) {
      const was = unremove(edits)
      return typeof was === 'object' ? { text: was.text, exists: current !== undefined } : 'failed'
    }
    if (current === undefined) return 'missing'
    if (edits[0]?.kind === 'create') return { text: '', exists: true }
    const undone = undo(current, edits)
    return typeof undone === 'object' ? { text: undone.text, exists: true } : 'changed'
  } catch {
    return 'failed'
  }
}

/** The page's request, read with care: a malformed file or edit is dropped, not guessed at. */
export const requestsOf = (value: unknown): { path: string; edits: Edit[] }[] => {
  if (!Array.isArray(value)) return []
  const out: { path: string; edits: Edit[] }[] = []
  for (const entry of value.slice(0, MAX_FILES) as unknown[]) {
    const file = entry as { path?: unknown; edits?: unknown }
    if (typeof file?.path !== 'string' || !file.path.trim() || !Array.isArray(file.edits) || file.edits.length === 0) continue
    const edits: Edit[] = []
    let broken = false
    for (const raw of file.edits.slice(0, MAX_EDITS) as unknown[]) {
      const edit = raw as Record<string, unknown>
      if (edit?.kind === 'create') edits.push({ kind: 'create', content: typeof edit.content === 'string' ? edit.content : '' })
      else if (edit?.kind === 'remove') edits.push({ kind: 'remove' })
      else if (edit?.kind === 'patch' && Array.isArray(edit.hunks) && edit.hunks.length > 0) {
        const hunks = (edit.hunks as Record<string, unknown>[]).map((hunk) => {
          const newStart = typeof hunk?.newStart === 'number' ? hunk.newStart : undefined
          const lines = Array.isArray(hunk?.lines) && hunk.lines.every((l) => typeof l === 'string') ? (hunk.lines) : undefined
          if (newStart === undefined || !lines) return undefined
          return { newStart, oldStart: typeof hunk.oldStart === 'number' ? hunk.oldStart : newStart, lines }
        })
        if (hunks.some((h) => h === undefined)) broken = true
        else edits.push({ kind: 'patch', hunks: hunks as { oldStart: number; newStart: number; lines: string[] }[] })
      } else broken = true
    }
    if (!broken && edits.length > 0) out.push({ path: file.path, edits })
  }
  return out
}
