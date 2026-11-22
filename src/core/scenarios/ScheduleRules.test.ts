import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { Scenario, ScenarioSchedule } from '../../../webview/src/protocol'
import { nextDue } from '../../../webview/src/scenarios/due'
import * as H from './ScheduleRules'
import { ScheduleStore } from './ScheduleStore'

const hour = (over: Partial<ScenarioSchedule> = {}): ScenarioSchedule => ({
  id: 'h1',
  scenarioId: 's1',
  scope: 'project',
  at: 9 * 60,
  repeat: 'daily',
  weekday: 1,
  inputs: {},
  nextAt: 0,
  lastAt: 0,
  missedAt: 0,
  ...over,
})

/** Local time, the way the clock reads it. */
const at = (y: number, m: number, d: number, h = 0, min = 0): number => new Date(y, m - 1, d, h, min).getTime()

describe('ScheduleRules.next', () => {
  // 2026-11-18 is a Wednesday.
  it('is today when the hour is still ahead, tomorrow once it has passed', () => {
    expect(H.next(hour(), at(2026, 11, 18, 8))).toBe(at(2026, 11, 18, 9))
    expect(H.next(hour(), at(2026, 11, 18, 9))).toBe(at(2026, 11, 19, 9))
  })

  it('skips the weekend for working days, and finds the weekday asked for', () => {
    expect(H.next(hour({ repeat: 'weekdays' }), at(2026, 11, 20, 10))).toBe(at(2026, 11, 23, 9))
    expect(H.next(hour({ repeat: 'weekly', weekday: 7 }), at(2026, 11, 18, 10))).toBe(at(2026, 11, 22, 9))
    expect(H.next(hour({ repeat: 'weekly', weekday: 3 }), at(2026, 11, 18, 10))).toBe(at(2026, 11, 25, 9))
  })

  it('keeps the wall clock across a change of hour, and agrees with what the page says', () => {
    const from = at(2026, 3, 28, 12)
    const sunday = H.next(hour({ at: 30 }), from)
    expect(new Date(sunday).getHours()).toBe(0)
    expect(new Date(sunday).getMinutes()).toBe(30)
    for (const repeat of ['once', 'daily', 'weekdays', 'weekly'] as const) {
      const one = hour({ repeat, weekday: 5, at: 17 * 60 + 45 })
      expect(H.next(one, at(2026, 11, 18, 18))).toBe(nextDue(one, at(2026, 11, 18, 18)))
    }
  })
})

describe('ScheduleRules', () => {
  const NOW = at(2026, 11, 18, 9, 2)

  it('is due for five minutes after its moment, missed after that, and never when unset', () => {
    expect(H.due(hour({ nextAt: at(2026, 11, 18, 9) }), NOW)).toBe(true)
    expect(H.due(hour({ nextAt: NOW + 1 }), NOW)).toBe(false)
    expect(H.missed(hour({ nextAt: NOW - H.GRACE_MS - 1 }), NOW)).toBe(true)
    expect(H.missed(hour({ nextAt: 0 }), NOW)).toBe(false)
  })

  it('arms a repeating hour for its next moment, a single one goes quiet and is dropped once it ran', () => {
    expect(H.armed(hour({ nextAt: at(2026, 11, 18, 9) }), NOW).nextAt).toBe(at(2026, 11, 19, 9))
    expect(H.armed(hour({ repeat: 'once', nextAt: at(2026, 11, 18, 9) }), NOW).nextAt).toBe(0)
    expect(H.settled(hour({ repeat: 'once' }), 1, NOW, true)).toBeUndefined()
    expect(H.settled(hour({ repeat: 'once' }), 1, NOW, false)).toMatchObject({ missedAt: 1 })
    expect(H.settled(hour({ missedAt: 5 }), 1, NOW, true)).toMatchObject({ lastAt: NOW, missedAt: 0 })
  })

  it('takes an hour only where it was read', () => {
    const list = [hour({ nextAt: 10 })]
    expect(H.claimHour(list, 'h1', 11, hour({ nextAt: 20 }))).toBeUndefined()
    expect(H.claimHour(list, 'h1', 10, hour({ nextAt: 20 }))?.[0].nextAt).toBe(20)
  })

  it('names new hours, changes one by its name, and drops those of deleted scenarios unless a shelf was unreadable', () => {
    const added = H.put([], hour({ id: '' }))
    expect(added[0].id).not.toBe('')
    expect(H.put(added, { ...added[0], at: 60 })).toHaveLength(1)
    expect(H.remove(added, added[0].id)).toEqual([])
    expect(H.keepOnly(added, [], undefined)).toBe(added)
    expect(H.keepOnly(added, [], [])).toEqual([])
    expect(H.keepOnly(added, [], [{ id: 's1', scope: 'user' } as Scenario])[0].scope).toBe('user')
  })

  it('gives hours read without a name a stable one', () => {
    const read = H.readSchedules([{ scenarioId: 's1', at: 60 }, { scenarioId: 's1', at: 60 }])!
    expect(read[0].id).toHaveLength(16)
    expect(read[1].id).not.toBe(read[0].id)
    expect(H.readSchedules([{ scenarioId: 's1', at: 60 }])![0].id).toBe(read[0].id)
    expect(H.readSchedules({})).toBeUndefined()
  })
})

describe('ScheduleStore', () => {
  const roots: string[] = []
  afterEach(() => {
    for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true })
  })
  const make = (): ScheduleStore => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codeside-hours-'))
    roots.push(root)
    return new ScheduleStore(root, '/some/project')
  }

  it('keeps hours, never writes over a file it could not read, and lets one window take an hour', () => {
    const store = make()
    expect(store.stored()).toEqual([])
    expect(store.put(hour({ id: '', nextAt: 10 }))).toBe(true)
    const [kept] = store.stored()!
    expect(store.claimHour(kept.id, 10, { ...kept, nextAt: 20 })).toBeDefined()
    expect(store.claimHour(kept.id, 10, { ...kept, nextAt: 20 })).toBeUndefined()
    store.settle(kept.id, 10, 15, true)
    expect(store.stored()![0]).toMatchObject({ nextAt: 20, lastAt: 15 })
    fs.writeFileSync(store.file, 'not json')
    expect(store.stored()).toBeUndefined()
    expect(store.put(hour())).toBe(false)
    expect(fs.readFileSync(store.file, 'utf8')).toBe('not json')
  })
})
