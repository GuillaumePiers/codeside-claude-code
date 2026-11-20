import * as fs from 'node:fs'
import { aliveLines } from './Rewind'

/**
 * Where a fork comes from: the conversation it branches off and the line of that conversation's
 * transcript it ends on. Ported (simplified) from ForkOrigin.kt.
 *
 * Fixed when the fork is made, not when its process first comes up: a parent still working would
 * otherwise put its later turns into the fork, past what the person saw when they pressed. The CLI is
 * then started with `--resume <source> --fork-session --resume-session-at <at>`: a new conversation
 * holding the lines up to `at`, under the same uuids.
 */
export interface ForkOrigin {
  /** The conversation forked, by the CLI's id. */
  source: string
  /** Its name when the fork was made: what the seam in the fork's feed calls it. */
  title: string
  /** Forked from a chosen message rather than whole. */
  cut: boolean
  /** The last line of the source the fork carries; undefined when it carries nothing. */
  at?: string
}

/** A fork asked to stop at a message the source does not hold: it carries all of it, and the page says so. */
export const FORK_WHOLE = 'FORK_WHOLE'

const PARENT_KEY = '{"parentUuid":'
const SYSTEM = '"type":"system"'
const HOOK_SUMMARY = '"subtype":"stop_hook_summary"'
const PROGRESS = '"type":"progress"'
const SIDECHAIN = '"isSidechain":true'

const uuidOf = (line: string): string | undefined => line.match(/"uuid":"([^"]+)"/)?.[1]

/** The CLI writes `parentUuid` as a line's first key: read from there and nowhere else. */
const parentOf = (line: string): string | undefined => line.match(/^\{"parentUuid":"([^"]*)"/)?.[1] || undefined

const linesOf = (file: string): string[] => {
  try {
    // A fork carries the conversation as it stands: not the turns a rewind dropped.
    return aliveLines(fs.readFileSync(file, 'utf8').split('\n'))
  } catch {
    return []
  }
}

interface Chain {
  parents: Map<string, string | undefined>
  doubtful: Set<string>
  last?: string
}

/**
 * `--resume-session-at` refuses a line it does not resume from (the CLI then exits): the system lines it
 * was never measured on, and progress lines, are stepped over to the nearest line above.
 */
const chainOf = (lines: string[]): Chain => {
  const chain: Chain = { parents: new Map(), doubtful: new Set() }
  for (const line of lines) {
    if (!line.startsWith(PARENT_KEY)) continue
    const uuid = uuidOf(line)
    if (!uuid) continue
    chain.parents.set(uuid, parentOf(line))
    if ((line.includes(SYSTEM) && !line.includes(HOOK_SUMMARY)) || line.includes(PROGRESS)) chain.doubtful.add(uuid)
    // A subagent's lines are not where the conversation goes on.
    if (!line.includes(SIDECHAIN)) chain.last = uuid
  }
  return chain
}

const resumable = (chain: Chain, uuid: string | undefined): string | undefined => {
  let at = uuid
  const seen = new Set<string>()
  while (at !== undefined && chain.doubtful.has(at) && !seen.has(at)) {
    seen.add(at)
    at = chain.parents.get(at)
  }
  return at
}

/**
 * A fork of `source` worked out against its transcript: all of it when `before` is undefined, otherwise
 * up to and not including that message. `missed`: the message was not found, and the fork carries all.
 */
export const resolveFork = (
  file: string | undefined,
  source: string,
  title: string,
  before?: string,
): { origin: ForkOrigin; missed: boolean } => {
  // Nothing on disk is nothing to carry: the CLI refuses a conversation it has no file for.
  if (!file) return { origin: { source, title, cut: before !== undefined }, missed: false }
  const lines = linesOf(file)
  const chain = chainOf(lines)
  if (before === undefined) return { origin: { source, title, cut: false, at: resumable(chain, chain.last) }, missed: false }

  const own = `"uuid":"${before}"`
  const queued = `"source_uuid":"${before}"`
  for (const line of lines) {
    if ((!line.includes(own) && !line.includes(queued)) || !line.startsWith(PARENT_KEY)) continue
    const parent = parentOf(line)
    // The first thing said: the fork has nothing to carry.
    return { origin: { source, title, cut: true, at: parent === undefined ? undefined : resumable(chain, parent) }, missed: false }
  }
  return { origin: { source, title, cut: false, at: resumable(chain, chain.last) }, missed: true }
}

/** The line the feed draws as the fork's mark, where the fork's own part begins. */
export const seamEvent = (origin: ForkOrigin): Record<string, unknown> => ({
  type: 'fork_seam',
  source: origin.source,
  title: origin.title,
  cut: origin.cut,
})

/** The uuids of the chain from `at` back to the first line: what a fork of the source carries. */
export const inheritedUuids = (file: string, at: string | undefined): Set<string> => {
  const kept = new Set<string>()
  if (!at) return kept
  const { parents } = chainOf(linesOf(file))
  for (let uuid: string | undefined = at; uuid !== undefined && !kept.has(uuid); uuid = parents.get(uuid)) kept.add(uuid)
  return kept
}
