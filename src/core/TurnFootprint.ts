import { execFile } from 'node:child_process'
import * as fs from 'node:fs'
import * as path from 'node:path'
import type { FileEdit, FilesSettledEvent } from '../../webview/src/protocol'

/**
 * What a turn really did to the project's files, for the `files_settled` line sent before its result (see
 * settleChanges in the page): the files its edit calls named, and the ones Bash or a subagent changed with no call
 * to say so. The plugin's TurnFootprint leaned on the IDE's own file system; here the project is held by git. At
 * the start of a turn `git stash create` makes a commit of the working tree without touching it; at its end the
 * tracked files are diffed against it. Untracked files are only listed, so a new one is known whole and a changed
 * or removed one only as changed. Outside a git repository there is no footprint.
 */
export interface Snapshot {
  root: string
  commit: string
  untracked: Map<string, { size: number; mtimeMs: number }>
  /** Whether every untracked file is in [untracked]; past [MAX_UNTRACKED] the list is cut. */
  complete: boolean
  /** When it was taken, in ms. */
  taken: number
}

export type SettledFile = FilesSettledEvent['files'][number]

const EMPTY_TREE = '4b825dc642cb6eb9a060e54bf8d69288fbee4904'
export const MAX_SETTLED_FILES = 500
export const MAX_UNTRACKED = 5000
const MAX_FILE_BYTES = 1024 * 1024
const MAX_HUNK_LINES = 20_000

const git = (cwd: string, args: string[], timeoutMs: number): Promise<string | undefined> =>
  new Promise((resolve) => {
    execFile(
      'git',
      ['-c', 'core.quotepath=off', ...args],
      // Never the index lock a `git commit` of the person's own would trip on.
      { cwd, timeout: timeoutMs, maxBuffer: 64 * 1024 * 1024, env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' } },
      (error, stdout) => resolve(error ? undefined : stdout),
    )
  })

const untrackedOf = async (
  root: string,
  timeoutMs: number,
  limit: number,
): Promise<{ files: Map<string, { size: number; mtimeMs: number }>; complete: boolean } | undefined> => {
  const listed = await git(root, ['ls-files', '--others', '--exclude-standard', '-z'], timeoutMs)
  if (listed === undefined) return undefined
  const names = listed.split('\0').filter(Boolean)
  const files = new Map<string, { size: number; mtimeMs: number }>()
  for (const name of names.slice(0, limit)) {
    try {
      const stat = fs.statSync(path.join(root, name))
      if (stat.isFile()) files.set(name, { size: stat.size, mtimeMs: stat.mtimeMs })
    } catch {
      // Gone between the listing and the look.
    }
  }
  return { files, complete: names.length <= limit }
}

/** The project as a turn finds it, or nothing outside a git repository or past the time allowed. */
export const takeSnapshot = async (cwd: string, timeoutMs = 3_000, limit = MAX_UNTRACKED): Promise<Snapshot | undefined> => {
  const started = Date.now()
  const left = () => Math.max(timeoutMs - (Date.now() - started), 1)
  // From the project's folder as the CLI names it, so a file reads the same in both lists (symbolic links).
  const up = await git(cwd, ['rev-parse', '--show-cdup'], left())
  if (up === undefined) return undefined
  const root = path.resolve(cwd, up.trim())
  const head = (await git(root, ['rev-parse', '--verify', '-q', 'HEAD'], left()))?.trim()
  // Before the first commit there is nothing to stash against: the turn is measured from nothing.
  const stash = head ? await git(root, ['stash', 'create'], left()) : ''
  if (stash === undefined) return undefined
  const commit = stash.trim() || head || EMPTY_TREE
  const untracked = await untrackedOf(root, left(), limit)
  if (!untracked || Date.now() - started > timeoutMs) return undefined
  return { root, commit, untracked: untracked.files, complete: untracked.complete, taken: started }
}

const readText = (file: string): string | undefined => {
  try {
    const stat = fs.statSync(file)
    if (!stat.isFile() || stat.size > MAX_FILE_BYTES) return undefined
    const text = fs.readFileSync(file, 'utf8')
    return text.includes('\0') ? undefined : text
  } catch {
    return undefined
  }
}

/** Whether [file] was made at or after [since], by its birth time; unknown where the file system keeps none. */
const madeSince = (file: string, since: number): 'after' | 'before' | 'unknown' => {
  try {
    const stat = fs.statSync(file)
    if (stat.birthtimeMs > 0) return stat.birthtimeMs >= since ? 'after' : 'before'
    return stat.mtimeMs < since ? 'before' : 'unknown'
  } catch {
    return 'before'
  }
}

const countLines = (text: string): number => (text ? text.split('\n').length - (text.endsWith('\n') ? 1 : 0) : 0)

const ESCAPES: Record<string, number> = { a: 7, b: 8, t: 9, n: 10, v: 11, f: 12, r: 13, '"': 34, '\\': 92 }

/** A path as git writes it: plain, or in double quotes with C escapes (octal for bytes) when it holds odd characters. */
export const unquote = (name: string): string => {
  if (!(name.length >= 2 && name.startsWith('"') && name.endsWith('"'))) return name
  const bytes: number[] = []
  const inner = Array.from(name.slice(1, -1))
  for (let i = 0; i < inner.length; i++) {
    const char = inner[i] ?? ''
    if (char !== '\\') {
      bytes.push(...Buffer.from(char))
      continue
    }
    const next = inner[i + 1] ?? ''
    const octal = /^[0-7]{3}/.exec(inner.slice(i + 1, i + 4).join(''))?.[0]
    if (octal) {
      bytes.push(parseInt(octal, 8))
      i += 3
    } else {
      bytes.push(ESCAPES[next] ?? next.charCodeAt(0))
      i += 1
    }
  }
  return Buffer.from(bytes).toString('utf8')
}

/** The path a `---`/`+++` line or the end of a `diff --git` line names, without its `a/` or `b/`. */
const sidePath = (raw: string, prefix: string): string | undefined => {
  const name = unquote(raw.trim())
  return name.startsWith(prefix) ? name.slice(prefix.length) : undefined
}

export interface FileDiff {
  name: string
  created: boolean
  deleted: boolean
  binary: boolean
  hunks: { oldStart: number; newStart: number; lines: string[] }[]
}

const HUNK = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@/

/** A unified diff from `git diff`, file by file, with hunks the way the CLI's structuredPatch has them. */
export const parseDiff = (text: string): FileDiff[] => {
  const files: FileDiff[] = []
  let file: FileDiff | undefined
  let hunk: FileDiff['hunks'][number] | undefined
  for (const line of text.split('\n')) {
    if (line.startsWith('diff --git ')) {
      // The name a binary file has nowhere else; the `+++`/`---` lines say it better for the others.
      const at = line.endsWith('"') ? line.lastIndexOf(' "b/') : line.lastIndexOf(' b/')
      file = { name: (at >= 0 ? sidePath(line.slice(at + 1), 'b/') : undefined) ?? '', created: false, deleted: false, binary: false, hunks: [] }
      hunk = undefined
      files.push(file)
      continue
    }
    if (!file) continue
    const range = line.match(HUNK)
    if (range) {
      hunk = { oldStart: Number(range[1]), newStart: Number(range[2]), lines: [] }
      file.hunks.push(hunk)
      continue
    }
    if (hunk) {
      if (line.startsWith(' ') || line.startsWith('-') || line.startsWith('+') || line.startsWith('\\')) hunk.lines.push(line)
      continue
    }
    if (line.startsWith('new file mode')) file.created = true
    else if (line.startsWith('deleted file mode')) file.deleted = true
    else if (line.startsWith('Binary files ')) file.binary = true
    else if (line.startsWith('+++ ')) file.name = sidePath(line.slice(4), 'b/') ?? file.name
    else if (line.startsWith('--- ') && file.deleted) file.name = sidePath(line.slice(4), 'a/') ?? file.name
  }
  return files.filter((one) => one.name)
}

const settledOf = (root: string, diff: FileDiff): SettledFile => {
  const file = path.join(root, diff.name)
  const marks = { ...(diff.created ? { created: true } : {}), ...(diff.deleted ? { deleted: true } : {}) }
  const lines = diff.hunks.flatMap((hunk) => hunk.lines)
  if (diff.binary || lines.length > MAX_HUNK_LINES) return { path: file, added: 0, removed: 0, uncounted: true, ...marks }
  if (diff.created) {
    const content = readText(file)
    if (content === undefined) return { path: file, added: 0, removed: 0, uncounted: true, ...marks }
    return { path: file, added: countLines(content), removed: 0, edits: [{ kind: 'create', content }], ...marks }
  }
  const edits: FileEdit[] = [{ kind: 'patch', hunks: diff.hunks }]
  if (diff.deleted) edits.push({ kind: 'remove' })
  return {
    path: file,
    added: lines.filter((line) => line.startsWith('+')).length,
    removed: lines.filter((line) => line.startsWith('-')).length,
    edits,
    ...marks,
  }
}

/** Every file changed since [snapshot], at most [MAX_SETTLED_FILES]; nothing when git cannot say in the time allowed. */
export const footprint = async (snapshot: Snapshot, timeoutMs = 5_000, limit = MAX_UNTRACKED): Promise<SettledFile[]> => {
  const { root, commit } = snapshot
  const diff = await git(
    root,
    ['diff', '--no-color', '--no-ext-diff', '--no-renames', '--src-prefix=a/', '--dst-prefix=b/', '-U3', commit, '--'],
    timeoutMs,
  )
  if (diff === undefined) return []
  const files = parseDiff(diff).map((one) => settledOf(root, one))

  const listed = await untrackedOf(root, timeoutMs, limit)
  const now = listed?.files
  if (now) {
    for (const [name, stat] of now) {
      const before = snapshot.untracked.get(name)
      const file = path.join(root, name)
      if (!before && !snapshot.complete) {
        // Cut from the first list, it may have been there all along: new only if born after it, never undone.
        const made = madeSince(file, snapshot.taken)
        if (made === 'before') continue
        files.push({ path: file, added: 0, removed: 0, ...(made === 'after' ? { created: true } : {}), uncounted: true })
      } else if (!before) {
        const content = readText(file)
        files.push(
          content === undefined
            ? { path: file, added: 0, removed: 0, created: true, uncounted: true }
            : { path: file, added: countLines(content), removed: 0, created: true, edits: [{ kind: 'create', content }] },
        )
      } else if (before.size !== stat.size || before.mtimeMs !== stat.mtimeMs) {
        files.push({ path: file, added: 0, removed: 0, uncounted: true })
      }
    }
    for (const name of snapshot.untracked.keys()) {
      if (!now.has(name) && !fs.existsSync(path.join(root, name))) {
        files.push({ path: path.join(root, name), added: 0, removed: 0, deleted: true, uncounted: true })
      }
    }
  }
  return files.slice(0, MAX_SETTLED_FILES)
}
