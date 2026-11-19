import { MinuteSet } from './Lines'

/**
 * What the statistics remember: one record per project per calendar day, the tokens read out of the
 * CLI's transcripts by the hour, and the moment each achievement tier was reached. Ported from
 * StatsData.kt; the file format is the original's, so a book can be carried over.
 *
 * Every figure only grows: a count, a sum or a high-water mark. Two copies of the same day (two VSCode
 * windows writing the same file) merge by the larger of each; two projects' days of the same date fold
 * by adding counts and keeping the higher marks, with the minutes joined as sets.
 */

/** Counts and sums: two projects' turns are two lots of turns. */
export const SUM_FIELDS = [
  'turns', 'prompts', 'sessions', 'forks', 'phonePrompts', 'phoneActions', 'earlyPrompts', 'latePrompts',
  'quickTurns', 'longTurns', 'edits', 'linesAdded', 'linesRemoved', 'singleLineEdits', 'testTurns',
  'permissionsAsked', 'permissionsAllowed', 'permissionsDenied', 'editsRefused', 'plansApproved', 'todosDone',
  'attachments', 'quotes', 'historian', 'watched', 'ranOutFiveHour',
  'turnMillis', 'tokensIn', 'tokensOut', 'tokensCacheRead', 'tokensCacheWrite',
] as const

/** High-water marks: the biggest edit of two days is the bigger of the two, not their sum. */
export const MAX_FIELDS = [
  'maxTurnsInHour', 'biggestEdit', 'maxFilesInTurn', 'mcpConnected', 'plugins', 'longestSession',
  'maxForksInTree', 'maxDepth', 'longestTurnMillis',
] as const

export type DayField = (typeof SUM_FIELDS)[number] | (typeof MAX_FIELDS)[number]

export const DAY_FIELDS: readonly DayField[] = [...SUM_FIELDS, ...MAX_FIELDS]

export type DayRecord = Record<DayField, number> & {
  minutes: MinuteSet
  cost: number
  tools: Map<string, number>
  models: Map<string, number>
  features: Map<string, number>
  /** The files edited that day, as short hashes: no path is kept. */
  files: Set<string>
  slash: Set<string>
  thanksWays: Set<string>
  ranOutWindows: Set<string>
  updatedAt: number
}

export const emptyDay = (): DayRecord => {
  const day = {
    minutes: MinuteSet.empty(),
    cost: 0,
    tools: new Map(),
    models: new Map(),
    features: new Map(),
    files: new Set(),
    slash: new Set(),
    thanksWays: new Set(),
    ranOutWindows: new Set(),
    updatedAt: 0,
  } as Partial<DayRecord>
  for (const field of DAY_FIELDS) (day as Record<string, number>)[field] = 0
  return day as DayRecord
}

/** Whether anything happened: a day without a single mark is not a day at work. */
export const isActive = (day: DayRecord): boolean => !day.minutes.isEmpty() || day.turns > 0 || day.prompts > 0

/** A model name the CLI signs its own words with ("<synthetic>") is no model at all. */
export const isRealModel = (model: string): boolean => model !== '' && !model.startsWith('<')

const joinCounts = (a: Map<string, number>, b: Map<string, number>, how: (x: number, y: number) => number): Map<string, number> => {
  const out = new Map<string, number>()
  for (const name of new Set([...a.keys(), ...b.keys()])) out.set(name, how(a.get(name) ?? 0, b.get(name) ?? 0))
  return out
}

const joinLists = (into: DayRecord, a: DayRecord, b: DayRecord): void => {
  into.minutes = a.minutes.union(b.minutes)
  into.files = new Set([...a.files, ...b.files])
  into.slash = new Set([...a.slash, ...b.slash])
  into.thanksWays = new Set([...a.thanksWays, ...b.thanksWays])
  into.ranOutWindows = new Set([...a.ranOutWindows, ...b.ranOutWindows])
  // One window that ran out while three projects worked ran out once: the set of windows says so.
  into.ranOutFiveHour = into.ranOutWindows.size
  into.updatedAt = Math.max(a.updatedAt, b.updatedAt)
}

/** Two copies of one day: the larger of every figure. Adding them would count the shared part twice. */
export const mergeDays = (a: DayRecord, b: DayRecord): DayRecord => {
  const merged = emptyDay()
  for (const field of DAY_FIELDS) merged[field] = Math.max(a[field], b[field])
  merged.cost = Math.max(a.cost, b.cost)
  merged.tools = joinCounts(a.tools, b.tools, Math.max)
  merged.models = joinCounts(a.models, b.models, Math.max)
  merged.features = joinCounts(a.features, b.features, Math.max)
  joinLists(merged, a, b)
  return merged
}

/** Two projects' days of the same date: counts add up, marks keep the higher, minutes are joined. */
export const foldDays = (a: DayRecord, b: DayRecord): DayRecord => {
  const folded = emptyDay()
  for (const field of SUM_FIELDS) folded[field] = a[field] + b[field]
  for (const field of MAX_FIELDS) folded[field] = Math.max(a[field], b[field])
  folded.cost = a.cost + b.cost
  const add = (x: number, y: number): number => x + y
  folded.tools = joinCounts(a.tools, b.tools, add)
  folded.models = joinCounts(a.models, b.models, add)
  folded.features = joinCounts(a.features, b.features, add)
  joinLists(folded, a, b)
  return folded
}

/** One project's share of a folder of transcripts: its name and its tokens by the hour since the epoch. */
export interface TokenProject {
  name: string
  hours: Map<number, number>
}

/**
 * The tokens one folder of transcripts holds, by the hour since the epoch: the same hour in every time
 * zone, so two readings of it fold by the larger. The calendar is applied on the way out.
 */
export interface TokenHome {
  hours: Map<number, number>
  readAt: number
  projects: Map<string, TokenProject>
  projectsReadAt: number
}

export const emptyTokenHome = (): TokenHome => ({ hours: new Map(), readAt: 0, projects: new Map(), projectsReadAt: 0 })

/** Each hour at the larger of what was known and what was read: a reading may hold part of an hour only. */
export const recordHours = (into: Map<number, number>, read: Map<number, number>): void => {
  for (const [hour, tokens] of read) if (tokens > (into.get(hour) ?? 0)) into.set(hour, tokens)
}

export const recordProjects = (home: TokenHome, read: Map<string, TokenProject>, at: number): void => {
  for (const [key, project] of read) {
    let known = home.projects.get(key)
    if (!known) {
      known = { name: project.name, hours: new Map() }
      home.projects.set(key, known)
    }
    if (project.name.trim()) known.name = project.name
    recordHours(known.hours, project.hours)
  }
  home.projectsReadAt = Math.max(home.projectsReadAt, at)
}

const mergeTokenHomes = (a: TokenHome, b: TokenHome): TokenHome => {
  const merged = emptyTokenHome()
  for (const home of [a, b]) {
    recordHours(merged.hours, home.hours)
    merged.readAt = Math.max(merged.readAt, home.readAt)
    recordProjects(merged, home.projects, home.projectsReadAt)
  }
  return merged
}

/** "2026-11-19" by the machine's calendar. */
export const localDate = (ms: number): string => {
  const date = new Date(ms)
  const pad = (n: number): string => String(n).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
}

export interface ProjectRecord {
  name: string
  days: Map<string, DayRecord>
}

/** Everything on disk, in memory. */
export class StatsSnapshot {
  /** When counting began on this machine; zero until then. */
  since = 0
  /** By the project's key - a hash, never its path. */
  projects = new Map<string, ProjectRecord>()
  /** Achievement id -> tier -> when it was reached. */
  earned = new Map<string, Map<number, number>>()
  /** By a hash of the transcripts folder's path. */
  tokens = new Map<string, TokenHome>()
  devicesPaired = 0
  /** Which set of achievement lines [earned] was written against (see Achievements.RULES_VERSION). */
  rulesVersion = 0

  private folded: Map<string, DayRecord> | undefined

  project(key: string, name: string): ProjectRecord {
    let record = this.projects.get(key)
    if (!record) {
      record = { name, days: new Map() }
      this.projects.set(key, record)
    }
    if (name.trim()) record.name = name
    return record
  }

  /** Every project's days folded by date, sorted: the machine's days, which is what the tab counts. */
  daysTogether(): Map<string, DayRecord> {
    if (this.folded) return this.folded
    const out = new Map<string, DayRecord>()
    for (const project of this.projects.values()) {
      for (const [day, record] of project.days) out.set(day, foldDays(out.get(day) ?? emptyDay(), record))
    }
    this.folded = new Map([...out.entries()].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
    return this.folded
  }

  /** Something changed: the folded days are no longer what the book says. */
  daysChanged(): void {
    this.folded = undefined
  }

  /** Every folder's tokens by local calendar day: each day's 24 hours, midnight first. */
  tokensByDay(): Map<string, number[]> {
    const out = new Map<string, number[]>()
    for (const home of this.tokens.values()) {
      for (const [hour, count] of home.hours) {
        if (count <= 0) continue
        const at = new Date(hour * 3_600_000)
        const day = localDate(at.getTime())
        let hours = out.get(day)
        if (!hours) {
          hours = new Array<number>(24).fill(0)
          out.set(day, hours)
        }
        hours[at.getHours()] += count
      }
    }
    return new Map([...out.entries()].sort(([a], [b]) => (a < b ? -1 : 1)))
  }

  /** Every project's tokens by local calendar day: the tab's list of where the tokens went. */
  tokensByProject(): Map<string, { name: string; days: Map<string, number> }> {
    const out = new Map<string, { name: string; days: Map<string, number> }>()
    for (const home of this.tokens.values()) {
      for (const [key, project] of home.projects) {
        let entry = out.get(key)
        if (!entry || (!entry.name.trim() && project.name.trim())) {
          entry = { name: project.name, days: entry?.days ?? new Map<string, number>() }
          out.set(key, entry)
        }
        for (const [hour, count] of project.hours) {
          if (count <= 0) continue
          const day = localDate(hour * 3_600_000)
          entry.days.set(day, (entry.days.get(day) ?? 0) + count)
        }
      }
    }
    return out
  }

  /**
   * This and another copy of the same file. A day both know is merged figure by figure; a tier is
   * earned at the earlier of two moments. `forgotten` says which ids a version of the rules dropped, so
   * an older copy does not bring them back.
   */
  mergedWith(other: StatsSnapshot, forgotten: (version: number) => Set<string>): StatsSnapshot {
    const merged = new StatsSnapshot()
    merged.since = this.since === 0 ? other.since : other.since === 0 ? this.since : Math.min(this.since, other.since)
    merged.devicesPaired = Math.max(this.devicesPaired, other.devicesPaired)
    merged.rulesVersion = Math.max(this.rulesVersion, other.rulesVersion)

    for (const key of new Set([...this.projects.keys(), ...other.projects.keys()])) {
      const mine = this.projects.get(key)
      const theirs = other.projects.get(key)
      const record = merged.project(key, mine?.name.trim() ? mine.name : (theirs?.name ?? ''))
      for (const day of new Set([...(mine?.days.keys() ?? []), ...(theirs?.days.keys() ?? [])])) {
        const a = mine?.days.get(day)
        const b = theirs?.days.get(day)
        record.days.set(day, a && b ? mergeDays(a, b) : (a ?? b)!)
      }
    }

    for (const id of new Set([...this.earned.keys(), ...other.earned.keys()])) {
      const tiers = new Map<number, number>()
      for (const [source, version] of [[this.earned, this.rulesVersion], [other.earned, other.rulesVersion]] as const) {
        if (forgotten(version).has(id) && version < merged.rulesVersion) continue
        for (const [tier, at] of source.get(id) ?? []) {
          const known = tiers.get(tier)
          tiers.set(tier, known === undefined ? at : Math.min(known, at))
        }
      }
      if (tiers.size > 0) merged.earned.set(id, tiers)
    }

    for (const key of new Set([...this.tokens.keys(), ...other.tokens.keys()])) {
      const a = this.tokens.get(key)
      const b = other.tokens.get(key)
      merged.tokens.set(key, a && b ? mergeTokenHomes(a, b) : (a ?? b)!)
    }
    return merged
  }
}

// --- The file -------------------------------------------------------------------------------

type Json = Record<string, unknown>

const num = (value: unknown): number => (typeof value === 'number' && Number.isFinite(value) ? value : 0)
const obj = (value: unknown): Json => (value && typeof value === 'object' && !Array.isArray(value) ? (value as Json) : {})
const strings = (value: unknown): string[] => (Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : [])
const counts = (value: unknown): Map<string, number> =>
  new Map(Object.entries(obj(value)).filter((entry): entry is [string, number] => typeof entry[1] === 'number'))
const hours = (value: unknown): Map<number, number> => {
  const out = new Map<number, number>()
  for (const [hour, count] of Object.entries(obj(value))) {
    const h = Number(hour)
    if (Number.isInteger(h) && num(count) > 0) out.set(h, num(count))
  }
  return out
}

export const encodeDay = (day: DayRecord): Json => {
  const out: Json = {}
  const minutes = day.minutes.encode()
  if (minutes) out.minutes = minutes
  for (const field of DAY_FIELDS) if (day[field] !== 0) out[field] = day[field]
  if (day.cost !== 0) out.cost = day.cost
  if (day.tools.size) out.tools = Object.fromEntries(day.tools)
  if (day.models.size) out.models = Object.fromEntries(day.models)
  if (day.features.size) out.features = Object.fromEntries(day.features)
  if (day.files.size) out.files = [...day.files]
  if (day.slash.size) out.slash = [...day.slash]
  if (day.thanksWays.size) out.thanksWays = [...day.thanksWays]
  if (day.ranOutWindows.size) out.ranOutWindows = [...day.ranOutWindows]
  out.updatedAt = day.updatedAt
  return out
}

export const decodeDay = (json: Json): DayRecord => {
  const day = emptyDay()
  day.minutes = MinuteSet.decode(typeof json.minutes === 'string' ? json.minutes : '')
  for (const field of DAY_FIELDS) day[field] = num(json[field])
  day.cost = num(json.cost)
  day.tools = counts(json.tools)
  day.models = counts(json.models)
  for (const name of [...day.models.keys()]) if (!isRealModel(name)) day.models.delete(name)
  day.features = counts(json.features)
  day.files = new Set(strings(json.files))
  day.slash = new Set(strings(json.slash))
  day.thanksWays = new Set(strings(json.thanksWays))
  day.ranOutWindows = new Set(strings(json.ranOutWindows))
  day.updatedAt = num(json.updatedAt)
  return day
}

export const encodeSnapshot = (snapshot: StatsSnapshot): string =>
  JSON.stringify({
    version: 1,
    since: snapshot.since,
    devicesPaired: snapshot.devicesPaired,
    rules: snapshot.rulesVersion,
    projects: Object.fromEntries(
      [...snapshot.projects].map(([key, project]) => [
        key,
        { name: project.name, days: Object.fromEntries([...project.days].map(([day, record]) => [day, encodeDay(record)])) },
      ]),
    ),
    earned: Object.fromEntries([...snapshot.earned].map(([id, tiers]) => [id, Object.fromEntries(tiers)])),
    tokens: Object.fromEntries(
      [...snapshot.tokens].map(([key, home]) => [
        key,
        {
          readAt: home.readAt,
          hours: Object.fromEntries(home.hours),
          projectsReadAt: home.projectsReadAt,
          projects: Object.fromEntries(
            [...home.projects].map(([project, record]) => [project, { name: record.name, hours: Object.fromEntries(record.hours) }]),
          ),
        },
      ]),
    ),
  })

/** Undefined when the text is not a book at all. */
export const decodeSnapshot = (text: string): StatsSnapshot | undefined => {
  let root: unknown
  try {
    root = JSON.parse(text)
  } catch {
    return undefined
  }
  if (!root || typeof root !== 'object' || Array.isArray(root)) return undefined
  const json = root as Json
  const snapshot = new StatsSnapshot()
  snapshot.since = num(json.since)
  snapshot.devicesPaired = num(json.devicesPaired)
  snapshot.rulesVersion = num(json.rules)

  for (const [key, value] of Object.entries(obj(json.projects))) {
    const project = obj(value)
    const record = snapshot.project(key, typeof project.name === 'string' ? project.name : '')
    for (const [day, dayValue] of Object.entries(obj(project.days))) record.days.set(day, decodeDay(obj(dayValue)))
  }
  for (const [id, value] of Object.entries(obj(json.earned))) {
    const tiers = new Map<number, number>()
    for (const [tier, at] of Object.entries(obj(value))) {
      if (Number.isInteger(Number(tier)) && typeof at === 'number') tiers.set(Number(tier), at)
    }
    snapshot.earned.set(id, tiers)
  }
  for (const [key, value] of Object.entries(obj(json.tokens))) {
    const home = obj(value)
    const record = emptyTokenHome()
    record.readAt = num(home.readAt)
    record.hours = hours(home.hours)
    record.projectsReadAt = num(home.projectsReadAt)
    for (const [project, projectValue] of Object.entries(obj(home.projects))) {
      const p = obj(projectValue)
      const tokens = { name: typeof p.name === 'string' ? p.name : '', hours: hours(p.hours) }
      if (tokens.hours.size > 0) record.projects.set(project, tokens)
    }
    snapshot.tokens.set(key, record)
  }
  return snapshot
}
