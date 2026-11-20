import { describe, expect, it } from 'vitest'
import { forgottenSince } from './Achievements'
import { StatsSnapshot, decodeSnapshot, emptyDay, encodeSnapshot, foldDays, isActive, mergeDays } from './StatsData'

const HOUR = 3_600_000

const day = (extra: Partial<ReturnType<typeof emptyDay>> = {}): ReturnType<typeof emptyDay> => Object.assign(emptyDay(), extra)

describe('a day', () => {
  it('is active with a minute, a turn or a message', () => {
    expect(isActive(emptyDay())).toBe(false)
    expect(isActive(day({ turns: 1 }))).toBe(true)
    const marked = emptyDay()
    marked.minutes.mark(3)
    expect(isActive(marked)).toBe(true)
  })

  it('merges with another copy of itself by the larger of each figure', () => {
    const a = day({ turns: 40, biggestEdit: 10, cost: 1, tools: new Map([['Read', 5]]), ranOutWindows: new Set(['w1']) })
    const b = day({ turns: 5, biggestEdit: 30, cost: 2, tools: new Map([['Read', 9], ['Bash', 1]]), ranOutWindows: new Set(['w1', 'w2']) })
    a.minutes.mark(1)
    b.minutes.mark(2)
    const merged = mergeDays(a, b)
    expect(merged.turns).toBe(40)
    expect(merged.biggestEdit).toBe(30)
    expect(merged.cost).toBe(2)
    expect(Object.fromEntries(merged.tools)).toEqual({ Read: 9, Bash: 1 })
    expect(merged.ranOutFiveHour).toBe(2)
    expect(merged.minutes.count()).toBe(2)
  })

  it('folds with another project of the same date: counts add, marks keep the higher, minutes join', () => {
    const a = day({ turns: 3, maxTurnsInHour: 4, cost: 1, models: new Map([['Opus', 2]]) })
    const b = day({ turns: 2, maxTurnsInHour: 7, cost: 0.5, models: new Map([['Opus', 1], ['Sonnet', 1]]) })
    a.minutes.mark(10)
    b.minutes.mark(10)
    b.minutes.mark(11)
    const folded = foldDays(a, b)
    expect(folded.turns).toBe(5)
    expect(folded.maxTurnsInHour).toBe(7)
    expect(folded.cost).toBe(1.5)
    expect(Object.fromEntries(folded.models)).toEqual({ Opus: 3, Sonnet: 1 })
    expect(folded.minutes.count()).toBe(2)
  })
})

describe('the book', () => {
  const book = (): StatsSnapshot => {
    const snapshot = new StatsSnapshot()
    snapshot.since = 1_000
    snapshot.rulesVersion = 5
    const record = day({ turns: 2, linesAdded: 30, cost: 0.25, tools: new Map([['Edit', 3]]), slash: new Set(['compact']) })
    record.minutes.mark(61)
    snapshot.project('p-1', 'one').days.set('2026-08-25', record)
    snapshot.earned.set('first-diff', new Map([[5, 1_234]]))
    snapshot.tokens.set('h-1', {
      hours: new Map([[100, 50]]),
      readAt: 9,
      projectsReadAt: 9,
      projects: new Map([['p-1', { name: 'one', hours: new Map([[100, 50]]) }]]),
    })
    return snapshot
  }

  it('survives the file with every figure intact', () => {
    const back = decodeSnapshot(encodeSnapshot(book()))!
    expect(encodeSnapshot(back)).toBe(encodeSnapshot(book()))
    const record = back.projects.get('p-1')!.days.get('2026-08-25')!
    expect(record.minutes.count()).toBe(1)
    expect([...record.slash]).toEqual(['compact'])
    expect(back.earned.get('first-diff')?.get(5)).toBe(1_234)
  })

  it('refuses a file that is not a book', () => {
    expect(decodeSnapshot('{ broken')).toBeUndefined()
    expect(decodeSnapshot('[1,2]')).toBeUndefined()
  })

  it('drops the CLI\'s own marks from the models as it reads', () => {
    const snapshot = book()
    snapshot.projects.get('p-1')!.days.get('2026-08-25')!.models = new Map([['<synthetic>', 1], ['Opus', 2]])
    const back = decodeSnapshot(encodeSnapshot(snapshot))!
    expect(Object.fromEntries(back.projects.get('p-1')!.days.get('2026-08-25')!.models)).toEqual({ Opus: 2 })
  })

  it('folds every project into the machine\'s days, in order', () => {
    const snapshot = book()
    snapshot.project('p-2', 'two').days.set('2026-08-25', day({ turns: 5 }))
    snapshot.project('p-2', 'two').days.set('2026-08-01', day({ turns: 1 }))
    snapshot.daysChanged()
    const days = snapshot.daysTogether()
    expect([...days.keys()]).toEqual(['2026-08-01', '2026-08-25'])
    expect(days.get('2026-08-25')!.turns).toBe(7)
    // Folded records are the book's copies, never its own.
    days.get('2026-08-01')!.turns = 99
    expect(snapshot.projects.get('p-2')!.days.get('2026-08-01')!.turns).toBe(1)
  })

  it('merges another copy: every day kept, the larger figures, the earlier moment, since at the earlier', () => {
    const mine = book()
    const theirs = book()
    theirs.since = 500
    theirs.projects.get('p-1')!.days.get('2026-08-25')!.turns = 9
    theirs.project('p-3', 'three').days.set('2026-08-26', day({ prompts: 1 }))
    theirs.earned.set('first-diff', new Map([[5, 999]]))
    theirs.tokens.get('h-1')!.hours.set(100, 70)
    const merged = mine.mergedWith(theirs, forgottenSince)
    expect(merged.since).toBe(500)
    expect(merged.projects.get('p-1')!.days.get('2026-08-25')!.turns).toBe(9)
    expect(merged.projects.get('p-3')!.days.has('2026-08-26')).toBe(true)
    expect(merged.earned.get('first-diff')!.get(5)).toBe(999)
    expect(merged.tokens.get('h-1')!.hours.get(100)).toBe(70)

    const never = new StatsSnapshot()
    expect(never.mergedWith(mine, forgottenSince).since).toBe(1_000)
  })

  it('does not let a copy measured against older lines bring forgotten tiers back', () => {
    const mine = book()
    const old = new StatsSnapshot()
    old.rulesVersion = 1
    old.earned.set('sprint', new Map([[5, 1]]))
    old.earned.set('first-diff', new Map([[5, 1]]))
    const merged = mine.mergedWith(old, forgottenSince)
    expect(merged.earned.has('sprint')).toBe(false)
    expect(merged.earned.get('first-diff')!.get(5)).toBe(1)
  })

  it('gives the tokens by local day and hour, every folder added up', () => {
    const snapshot = new StatsSnapshot()
    const at = Date.UTC(2026, 9, 16, 9) / HOUR
    snapshot.tokens.set('h-1', { hours: new Map([[at, 100], [at + 1, 0]]), readAt: 0, projectsReadAt: 0, projects: new Map() })
    snapshot.tokens.set('h-2', {
      hours: new Map([[at, 20]]),
      readAt: 0,
      projectsReadAt: 0,
      projects: new Map([['p-1', { name: 'one', hours: new Map([[at, 20], [at + 24, 5]]) }]]),
    })
    const byDay = snapshot.tokensByDay()
    expect([...byDay.keys()]).toEqual(['2026-10-16'])
    expect(byDay.get('2026-10-16')![9]).toBe(120)
    expect(Object.fromEntries(snapshot.tokensByProject().get('p-1')!.days)).toEqual({ '2026-10-16': 20, '2026-10-17': 5 })
  })
})
