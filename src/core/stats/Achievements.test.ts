import * as fs from 'node:fs'
import * as path from 'node:path'
import { describe, expect, it } from 'vitest'
import {
  ACHIEVEMENTS,
  RULES_VERSION,
  TIERS,
  bestStreak,
  evaluate,
  forgottenSince,
  fullWeeks,
  holidayDaysOff,
  metricsOf,
  returns,
  targetOf,
  tierOf,
} from './Achievements'
import { StatsSnapshot, emptyDay } from './StatsData'

const days = (...dates: string[]): number[] => dates.map((date) => Date.parse(date) / 86_400_000)
const definition = (id: string) => ACHIEVEMENTS.find((d) => d.id === id)!

describe('the achievements', () => {
  it('are forty-two, ids unique', () => {
    expect(ACHIEVEMENTS).toHaveLength(42)
    expect(new Set(ACHIEVEMENTS.map((d) => d.id)).size).toBe(42)
  })

  it('are the ones the interface names, in the same order', () => {
    const catalogue = fs.readFileSync(path.join(__dirname, '../../../webview/src/stats/catalogue.ts'), 'utf8')
    // An achievement's id sits two levels in, a group's one level in: the indent tells them apart.
    const ids = [...catalogue.matchAll(/\n {8}id: '([a-z-]+)'/g)].map((match) => match[1])
    expect(ACHIEVEMENTS.map((d) => d.id)).toEqual(ids)
  })

  it('agree with the interface on how many lines each has', () => {
    const catalogue = fs.readFileSync(path.join(__dirname, '../../../webview/src/stats/catalogue.ts'), 'utf8')
    const ids = [...catalogue.matchAll(/\n {8}id: '([a-z-]+)'/g)]
    const declared = [...catalogue.matchAll(/\n {8}steps: (\d+)/g)].map((match) => {
      const owner = ids.filter((id) => id.index < match.index).at(-1)![1]
      return [owner, Number(match[1])] as const
    })
    expect(declared.length).toBeGreaterThan(0)
    for (const [id, count] of declared) expect(definition(id).ladder?.length, id).toBe(count)
  })

  it('count the lines a ladder crosses and name the next', () => {
    const steady = definition('steady-hand')
    expect(tierOf(steady, 2)).toBe(0)
    expect(tierOf(steady, 23)).toBe(3)
    expect(targetOf(steady, 3)).toBe(30)
    expect(tierOf(steady, 60)).toBe(5)
    expect(targetOf(steady, 5)).toBeUndefined()
  })

  it('light every tier of a milestone at once', () => {
    const forked = definition('forked')
    expect(tierOf(forked, 0)).toBe(0)
    expect(targetOf(forked, 0)).toBe(1)
    expect(tierOf(forked, 1)).toBe(TIERS)
    expect(targetOf(forked, TIERS)).toBeUndefined()
  })
})

describe('the habit figures', () => {
  it('find the longest run of consecutive days', () => {
    expect(bestStreak(days('2026-08-01', '2026-08-02', '2026-08-03', '2026-08-10', '2026-08-11'))).toBe(3)
  })

  it('need all seven days for a full week, and a week away for a return', () => {
    const week = days('2026-08-17', '2026-08-18', '2026-08-19', '2026-08-20', '2026-08-21', '2026-08-22', '2026-08-23')
    expect(fullWeeks(week)).toBe(1)
    expect(fullWeeks(week.slice(1))).toBe(0)
    expect(returns(days('2026-08-01', '2026-08-09', '2026-08-10', '2026-08-15'))).toBe(1)
  })

  it('count a holiday once it is over, quiet, and after counting began', () => {
    const active = new Set(days('2026-12-27', '2026-12-31', '2027-01-05'))
    const [since] = days('2026-12-26')
    expect(holidayDaysOff(active, since, days('2026-12-31')[0])).toBe(4)
    expect(holidayDaysOff(active, since, days('2027-03-01')[0])).toBe(5)
    expect(holidayDaysOff(active, since, days('2028-02-01')[0])).toBe(14)
    expect(holidayDaysOff(active, undefined, days('2028-02-01')[0])).toBe(0)
  })
})

describe('evaluate', () => {
  const book = (): StatsSnapshot => {
    const snapshot = new StatsSnapshot()
    snapshot.devicesPaired = 1
    const one = emptyDay()
    one.minutes.mark(1)
    one.edits = 2
    one.tools = new Map([['Read', 60], ['Grep', 30], ['Glob', 25], ['Bash', 5]])
    one.slash = new Set(['compact', 'my-own'])
    one.thanksWays = new Set(['github'])
    snapshot.project('p-1', 'one').days.set('2026-08-22', one)
    const two = emptyDay()
    two.turns = 1
    two.tools = new Map([['Read', 50]])
    two.slash = new Set(['compact', 'model'])
    two.thanksWays = new Set(['github', 'share'])
    snapshot.project('p-2', 'two').days.set('2026-08-23', two)
    return snapshot
  }

  it('folds every project\'s days into the figures', () => {
    const metrics = metricsOf(book(), '2026-08-24')
    expect(metrics.activeDays).toBe(2)
    expect(metrics.weekendDays).toBe(2)
    expect(metrics.bestStreak).toBe(2)
    expect(metrics.reads).toBe(110)
    expect(metrics.searches).toBe(55)
    expect(metrics.slashCommands).toBe(2)
    expect(metrics.thanks).toBe(2)
    expect(metrics.daysSinceFirst).toBe(3)
    expect(metrics.devicesPaired).toBe(1)
  })

  it('hands back every achievement with its tier, target and line', () => {
    const states = evaluate(book(), '2026-08-24')
    expect(states).toHaveLength(42)
    expect(states.find((s) => s.id === 'reader')).toEqual({ id: 'reader', tier: 1, value: 110, target: 1000, line: 100, steps: 5 })
    expect(states.find((s) => s.id === 'first-diff')).toEqual({ id: 'first-diff', tier: 5, value: 2, line: 1, steps: 1 })
    expect(states.find((s) => s.id === 'thanks')).toMatchObject({ tier: 2, target: 3, steps: 3 })
  })

  it('does not take back a tier already written down', () => {
    expect(evaluate(new StatsSnapshot(), '2026-08-24', new Map([['reader', 3]])).find((s) => s.id === 'reader')).toMatchObject({
      tier: 3,
      value: 0,
      target: 15000,
    })
  })

  it('forgets only what moved since a book was last measured', () => {
    expect(forgottenSince(RULES_VERSION).size).toBe(0)
    expect([...forgottenSince(4)]).toEqual(['hours-in-panel', 'deep-work', 'marathon', 'full-day'])
    expect(forgottenSince(0).has('sprint')).toBe(true)
  })
})
