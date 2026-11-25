import type { Dict } from '../i18n/en'
import { compactNumber, groupThousands } from './format'

/**
 * The achievements as the tab lays them out: the group each sits in, its unit, and whether it is a
 * milestone or a ladder of its own length. The words - name, hint, how its figure is put - are in the
 * dictionaries, under `stats.items` and `stats.groups`, keyed by the same ids.
 *
 * The rules - which figure, and where the five lines are - live on the IDE's side (see Achievements.kt),
 * keyed by the same ids; the tab is handed each achievement's tier, figure and next line ready-made and
 * only dresses them. A test on either side fails if the two lists part ways.
 */

export type AchievementUnit = 'count' | 'days' | 'lines'

export interface AchievementSpec {
  id: string
  unit: AchievementUnit
  /**
   * A milestone: one line to cross rather than five. Drawn as a single bar and as "done" rather than as a
   * tier - a first fork is not a thing that comes in fifths, and five pips promised four steps behind it
   * that do not exist.
   */
  milestone?: boolean
  /**
   * How many lines the ladder has, when it is not five.
   *
   * The lines themselves live on the IDE's side and travel with each achievement (see
   * AchievementState.steps); this is what the harness draws from and what an older IDE's silence falls
   * back to. A test reads the rules file and fails if the two disagree.
   */
  steps?: number
}

export interface AchievementGroup {
  id: string
  items: AchievementSpec[]
}

/** What a card says, in the panel's language (see `stats.items` in the dictionaries). */
export interface AchievementWords {
  name: string
  hint: string
  /** The words for "earned lately": what the tier was earned for, in a short line. */
  note: (value: number) => string
  /**
   * What the figure is called once the top tier is reached and there is no target left to write it
   * against: "4 weeks", "3 times", "done". Absent means the figure itself, in its unit.
   */
  done?: (value: number) => string
}

export type StatsWords = Dict['stats']

export const wordsOf = (words: StatsWords, id: string): AchievementWords =>
  (words.items as Record<string, AchievementWords>)[id] ?? { name: id, hint: '', note: () => '' }

export const groupWordsOf = (words: StatsWords, id: string): { name: string; note: string } =>
  (words.groups as Record<string, { name: string; note: string }>)[id] ?? { name: id, note: '' }

export const ACHIEVEMENT_GROUPS: AchievementGroup[] = [
  {
    id: 'habit',
    items: [
      { id: 'steady-hand', unit: 'days' },
      { id: 'month-straight', unit: 'days', milestone: true },
      { id: 'quarter', unit: 'days' },
      { id: 'weekend-crew', unit: 'days' },
      { id: 'early-riser', unit: 'count' },
      { id: 'night-shift', unit: 'count' },
      { id: 'full-week', unit: 'count' },
      { id: 'second-wind', unit: 'count' },
      { id: 'two-hundred', unit: 'count' },
      { id: 'a-year-in', unit: 'days' },
      { id: 'home-for-the-holidays', unit: 'days' },
    ],
  },
  {
    id: 'pace',
    items: [
      { id: 'sprint', unit: 'count' },
      { id: 'quick-turn', unit: 'count' },
      { id: 'long-haul', unit: 'count' },
    ],
  },
  {
    id: 'code',
    items: [
      { id: 'first-diff', unit: 'count', milestone: true },
      { id: 'lines-written', unit: 'lines' },
      { id: 'big-diff', unit: 'lines' },
      { id: 'surgeon', unit: 'count' },
      { id: 'refactor', unit: 'count' },
      { id: 'housekeeper', unit: 'lines' },
      { id: 'test-first', unit: 'count' },
      { id: 'rollback', unit: 'count' },
    ],
  },
  {
    id: 'tools',
    items: [
      { id: 'reader', unit: 'count' },
      { id: 'grep-hound', unit: 'count' },
      { id: 'shell', unit: 'count' },
      { id: 'writer', unit: 'count' },
      { id: 'todo-keeper', unit: 'count' },
      { id: 'planner', unit: 'count' },
      { id: 'mcp', unit: 'count' },
      { id: 'plugin-shelf', unit: 'count' },
      { id: 'slash', unit: 'count' },
      { id: 'attachment', unit: 'count' },
    ],
  },
  {
    id: 'around',
    items: [
      { id: 'forked', unit: 'count', milestone: true },
      { id: 'fork-master', unit: 'count' },
      { id: 'deep-tree', unit: 'count' },
      { id: 'quoted', unit: 'count' },
      { id: 'historian', unit: 'count' },
      { id: 'remote', unit: 'count', milestone: true },
      { id: 'on-the-road', unit: 'count' },
      { id: 'watched', unit: 'count' },
      { id: 'ceiling', unit: 'count' },
      { id: 'thanks', unit: 'count', steps: 3 },
    ],
  },
]

export const ACHIEVEMENTS: AchievementSpec[] = ACHIEVEMENT_GROUPS.flatMap((group) => group.items)

export const ACHIEVEMENT_BY_ID: Record<string, AchievementSpec> = Object.fromEntries(
  ACHIEVEMENTS.map((spec) => [spec.id, spec]),
)

export const ACHIEVEMENT_COUNT = ACHIEVEMENTS.length

export const TIER_COUNT = 5

/** "I" to "V"; the empty string for locked. */
export const ROMAN = ['', 'I', 'II', 'III', 'IV', 'V']

/**
 * The figure against its target, in the achievement's own words: "23/30", "18k/100k", and
 * once the top is reached, whatever the achievement calls being done.
 */
export const achievementValue = (spec: AchievementSpec, value: number, target: number | undefined, words: StatsWords): string => {
  if (target === undefined) {
    const done = wordsOf(words, spec.id).done
    if (done) return done(value)
    if (spec.milestone) return words.done
    return figure(spec.unit, value)
  }

  return `${figure(spec.unit, value)}/${figure(spec.unit, target)}`
}

const figure = (unit: AchievementUnit, value: number): string =>
  unit === 'lines' ? compactNumber(value) : groupThousands(value)
