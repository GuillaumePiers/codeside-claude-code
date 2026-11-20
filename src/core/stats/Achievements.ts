import { isActive, localDate, type StatsSnapshot } from './StatsData'

/**
 * The achievements: the figure each is measured by and the lines to cross. Ported from Achievements.kt.
 *
 * The words, icons and paint live in the interface (webview/src/stats/catalogue.ts), keyed by the same
 * ids; Achievements.test.ts fails if the two lists part ways. A ladder has its lines (five for most); a
 * milestone has one and lights the top tier at once. A tier once earned is never taken back.
 */

export interface Metrics {
  bestStreak: number
  activeDays: number
  weekendDays: number
  earlyPrompts: number
  latePrompts: number
  fullWeeks: number
  returns: number
  sessions: number
  daysSinceFirst: number
  holidayDaysOff: number
  maxTurnsInHour: number
  quickTurns: number
  longTurns: number
  edits: number
  linesAdded: number
  linesRemoved: number
  biggestEdit: number
  singleLineEdits: number
  maxFilesInTurn: number
  testTurns: number
  editsRefused: number
  reads: number
  searches: number
  commands: number
  writes: number
  todosDone: number
  plansApproved: number
  mcpConnected: number
  plugins: number
  slashCommands: number
  attachments: number
  forks: number
  maxForksInTree: number
  maxDepth: number
  quotes: number
  historian: number
  devicesPaired: number
  phonePrompts: number
  watched: number
  ranOutFiveHour: number
  thanks: number
}

export interface Definition {
  id: string
  /** The lines in the metric's own unit, or undefined for a milestone. */
  ladder?: number[]
  milestone?: number
  metric: keyof Metrics
}

export const TIERS = 5

const ladder = (id: string, metric: keyof Metrics, ...steps: number[]): Definition => ({ id, ladder: steps, metric })
const milestone = (id: string, metric: keyof Metrics, threshold: number): Definition => ({ id, milestone: threshold, metric })

export const ACHIEVEMENTS: Definition[] = [
  // Habit
  ladder('steady-hand', 'bestStreak', 3, 7, 14, 30, 60),
  milestone('month-straight', 'bestStreak', 30),
  ladder('quarter', 'activeDays', 7, 21, 45, 70, 90),
  ladder('weekend-crew', 'weekendDays', 1, 5, 10, 25, 50),
  ladder('early-riser', 'earlyPrompts', 10, 50, 150, 500, 1200),
  ladder('night-shift', 'latePrompts', 10, 50, 150, 500, 1200),
  ladder('full-week', 'fullWeeks', 1, 2, 4, 8, 16),
  ladder('second-wind', 'returns', 1, 2, 3, 5, 10),
  ladder('two-hundred', 'sessions', 5, 25, 50, 100, 200),
  ladder('a-year-in', 'daysSinceFirst', 7, 30, 90, 180, 365),
  ladder('home-for-the-holidays', 'holidayDaysOff', 1, 2, 5, 9, 18),
  // Pace
  ladder('sprint', 'maxTurnsInHour', 5, 10, 20, 35, 60),
  ladder('quick-turn', 'quickTurns', 25, 150, 600, 1500, 3000),
  ladder('long-haul', 'longTurns', 5, 50, 250, 800, 2000),
  // Code
  milestone('first-diff', 'edits', 1),
  ladder('lines-written', 'linesAdded', 50_000, 350_000, 2_500_000, 15_000_000, 100_000_000),
  ladder('big-diff', 'biggestEdit', 150, 400, 900, 1600, 2500),
  ladder('surgeon', 'singleLineEdits', 10, 50, 150, 400, 1000),
  ladder('refactor', 'maxFilesInTurn', 3, 8, 16, 30, 50),
  ladder('housekeeper', 'linesRemoved', 500, 2500, 10000, 40000, 100000),
  ladder('test-first', 'testTurns', 10, 50, 150, 400, 1000),
  ladder('rollback', 'editsRefused', 1, 10, 40, 100, 250),
  // Tools
  ladder('reader', 'reads', 100, 1000, 5000, 15000, 40000),
  ladder('grep-hound', 'searches', 50, 500, 2500, 8000, 25000),
  ladder('shell', 'commands', 100, 1000, 6000, 25000, 100000),
  ladder('writer', 'writes', 10, 100, 500, 2000, 7500),
  ladder('todo-keeper', 'todosDone', 5, 25, 75, 200, 500),
  ladder('planner', 'plansApproved', 1, 10, 30, 80, 200),
  ladder('mcp', 'mcpConnected', 1, 3, 6, 10, 15),
  ladder('plugin-shelf', 'plugins', 1, 3, 6, 12, 20),
  ladder('slash', 'slashCommands', 1, 3, 7, 12, 20),
  ladder('attachment', 'attachments', 10, 100, 400, 1200, 4000),
  // Around the panel
  milestone('forked', 'forks', 1),
  ladder('fork-master', 'maxForksInTree', 2, 5, 10, 25, 50),
  ladder('deep-tree', 'maxDepth', 1, 2, 3, 4, 5),
  ladder('quoted', 'quotes', 10, 50, 150, 400, 1000),
  ladder('historian', 'historian', 1, 5, 15, 40, 100),
  milestone('remote', 'devicesPaired', 1),
  ladder('on-the-road', 'phonePrompts', 5, 50, 150, 400, 1000),
  ladder('watched', 'watched', 1, 5, 15, 40, 100),
  ladder('ceiling', 'ranOutFiveHour', 1, 5, 20, 60, 150),
  // One line for each free way of saying thanks: a star, a review, a word passed on.
  ladder('thanks', 'thanks', 1, 2, 3),
]

export const steps = (definition: Definition): number => definition.ladder?.length ?? 1

export const tierOf = (definition: Definition, value: number): number =>
  definition.milestone !== undefined
    ? value >= definition.milestone ? TIERS : 0
    : definition.ladder!.filter((line) => value >= line).length

/** The next line to cross above a standing tier, or undefined when none is left. */
export const targetOf = (definition: Definition, tier: number): number | undefined =>
  definition.milestone !== undefined ? (tier > 0 ? undefined : definition.milestone) : definition.ladder![tier]

/** The line the standing tier was earned for, or undefined while nothing is earned. */
export const lineOf = (definition: Definition, tier: number): number | undefined =>
  definition.milestone !== undefined
    ? tier > 0 ? definition.milestone : undefined
    : tier > 0 ? definition.ladder![tier - 1] : undefined

/**
 * Which set of lines a book was last measured against. Raised whenever a threshold moves; the ids that
 * moved are forgotten once (RECALIBRATIONS), so a tier never stands against a line that no longer exists.
 */
export const RULES_VERSION = 5

const RECALIBRATIONS: Record<number, string[]> = {
  2: [
    'first-hour', 'ten-hours', 'hundred-hours', 'five-hundred',
    'early-riser', 'night-shift', 'deep-work', 'marathon', 'full-day', 'sprint', 'quick-turn',
    'long-haul', 'big-diff', 'surgeon', 'refactor', 'housekeeper', 'test-first', 'rollback', 'reader',
    'grep-hound', 'shell', 'writer', 'todo-keeper', 'planner', 'mcp', 'plugin-shelf', 'slash',
    'attachment', 'quoted', 'historian', 'on-the-road', 'watched', 'ceiling', 'thanks',
  ],
  3: ['thanks'],
  4: ['thousand-lines', 'ten-thousand', 'hundred-thousand', 'million-lines', 'first-hour', 'ten-hours', 'hundred-hours', 'five-hundred'],
  5: ['hours-in-panel', 'deep-work', 'marathon', 'full-day'],
}

/** The achievements whose lines moved since a book was last measured at `version`. */
export const forgottenSince = (version: number): Set<string> =>
  version >= RULES_VERSION
    ? new Set()
    : new Set(Object.entries(RECALIBRATIONS).flatMap(([v, ids]) => (Number(v) > version ? ids : [])))

/** The CLI's own slash commands: only these count for "Slash" - a person's own commands are theirs already. */
export const BUILT_IN_COMMANDS = new Set([
  'clear', 'compact', 'context', 'cost', 'doctor', 'effort', 'fork', 'help', 'init', 'memory', 'model',
  'permissions', 'plugins', 'release-notes', 'resume', 'review', 'status', 'usage', 'mcp', 'config',
  'hooks', 'agents', 'skills', 'rewind', 'export', 'stats', 'todos', 'bug', 'login', 'logout',
])

export interface AchievementState {
  id: string
  tier: number
  value: number
  target?: number
  line?: number
  steps: number
}

// --- Dates, as days since the epoch on the calendar (no time zone: these are calendar dates) -------

const DAY_MS = 86_400_000
const dayNumber = (date: string): number => Date.UTC(+date.slice(0, 4), +date.slice(5, 7) - 1, +date.slice(8, 10)) / DAY_MS
const isDate = (date: string): boolean => /^\d{4}-\d{2}-\d{2}$/.test(date) && Number.isFinite(dayNumber(date))
/** 0 = Monday ... 6 = Sunday. 1970-01-01 was a Thursday. */
const weekday = (day: number): number => (((day + 3) % 7) + 7) % 7

/** The longest run of consecutive calendar days with something happening on each. */
export const bestStreak = (days: number[]): number => {
  let best = 0
  let run = 0
  let previous: number | undefined
  for (const day of [...days].sort((a, b) => a - b)) {
    run = previous !== undefined && previous + 1 === day ? run + 1 : 1
    best = Math.max(best, run)
    previous = day
  }
  return best
}

/** Weeks, Monday to Sunday, with all seven days active. */
export const fullWeeks = (days: number[]): number => {
  const weeks = new Map<number, Set<number>>()
  for (const day of days) {
    const monday = day - weekday(day)
    const week = weeks.get(monday) ?? new Set<number>()
    week.add(day)
    weeks.set(monday, week)
  }
  return [...weeks.values()].filter((week) => week.size === 7).length
}

/** A week away: seven days without a mark between two active ones. */
export const AWAY_DAYS = 7

/** Times the person came back after a week or more away. */
export const returns = (days: number[]): number => {
  let count = 0
  let previous: number | undefined
  for (const day of [...days].sort((a, b) => a - b)) {
    if (previous !== undefined && day - previous - 1 >= AWAY_DAYS) count++
    previous = day
  }
  return count
}

/**
 * The quiet days of Christmas Eve to New Year's Day that have already gone by since counting began,
 * across the years. A day still ahead, or before counting began, is nobody's to claim.
 */
export const holidayDaysOff = (active: Set<number>, since: number | undefined, today: number): number => {
  if (since === undefined) return 0
  const year = (day: number): number => new Date(day * DAY_MS).getUTCFullYear()
  let count = 0
  for (let y = year(since) - 1; y <= year(today); y++) {
    const end = Date.UTC(y + 1, 0, 1) / DAY_MS
    for (let day = Date.UTC(y, 11, 24) / DAY_MS; day <= end; day++) {
      if (day >= since && day < today && !active.has(day)) count++
    }
  }
  return count
}

/** The figures every achievement is measured by, out of all the machine's days at once. */
export const metricsOf = (snapshot: StatsSnapshot, today: string): Metrics => {
  const m = Object.fromEntries(
    ACHIEVEMENTS.map((definition) => [definition.metric, 0]),
  ) as unknown as Metrics
  const active: number[] = []
  const slash = new Set<string>()
  const thanks = new Set<string>()

  for (const [date, day] of snapshot.daysTogether()) {
    if (!isDate(date)) continue
    if (isActive(day)) active.push(dayNumber(date))
    m.earlyPrompts += day.earlyPrompts
    m.latePrompts += day.latePrompts
    m.sessions += day.sessions
    m.maxTurnsInHour = Math.max(m.maxTurnsInHour, day.maxTurnsInHour)
    m.quickTurns += day.quickTurns
    m.longTurns += day.longTurns
    m.edits += day.edits
    m.linesAdded += day.linesAdded
    m.linesRemoved += day.linesRemoved
    m.biggestEdit = Math.max(m.biggestEdit, day.biggestEdit)
    m.singleLineEdits += day.singleLineEdits
    m.maxFilesInTurn = Math.max(m.maxFilesInTurn, day.maxFilesInTurn)
    m.testTurns += day.testTurns
    m.editsRefused += day.editsRefused
    m.reads += day.tools.get('Read') ?? 0
    m.searches += (day.tools.get('Grep') ?? 0) + (day.tools.get('Glob') ?? 0)
    m.commands += day.tools.get('Bash') ?? 0
    m.writes += day.tools.get('Write') ?? 0
    m.todosDone += day.todosDone
    m.plansApproved += day.plansApproved
    m.mcpConnected = Math.max(m.mcpConnected, day.mcpConnected)
    m.plugins = Math.max(m.plugins, day.plugins)
    for (const name of day.slash) if (BUILT_IN_COMMANDS.has(name)) slash.add(name)
    for (const way of day.thanksWays) thanks.add(way)
    m.attachments += day.attachments
    m.forks += day.forks
    m.maxForksInTree = Math.max(m.maxForksInTree, day.maxForksInTree)
    m.maxDepth = Math.max(m.maxDepth, day.maxDepth)
    m.quotes += day.quotes
    m.historian += day.historian
    m.phonePrompts += day.phonePrompts
    m.watched += day.watched
    m.ranOutFiveHour += day.ranOutFiveHour
  }

  const todayNumber = dayNumber(today)
  m.slashCommands = slash.size
  m.thanks = thanks.size
  m.devicesPaired = snapshot.devicesPaired
  m.activeDays = active.length
  m.weekendDays = active.filter((day) => weekday(day) >= 5).length
  m.bestStreak = bestStreak(active)
  m.fullWeeks = fullWeeks(active)
  m.returns = returns(active)
  m.daysSinceFirst = active.length > 0 ? Math.max(0, todayNumber - Math.min(...active) + 1) : 0
  const sinceDay = snapshot.since > 0 ? dayNumber(localDate(snapshot.since)) : undefined
  m.holidayDaysOff = holidayDaysOff(new Set(active), sinceDay, todayNumber)
  return m
}

/** Where every achievement stands; `earned` holds the tiers already reached, a floor under the answer. */
export const evaluate = (snapshot: StatsSnapshot, today: string, earned: Map<string, number> = new Map()): AchievementState[] => {
  const metrics = metricsOf(snapshot, today)
  return ACHIEVEMENTS.map((definition) => {
    const value = metrics[definition.metric]
    const tier = Math.max(tierOf(definition, value), earned.get(definition.id) ?? 0)
    return {
      id: definition.id,
      tier,
      value,
      target: targetOf(definition, tier),
      line: lineOf(definition, tier),
      steps: steps(definition),
    }
  })
}
