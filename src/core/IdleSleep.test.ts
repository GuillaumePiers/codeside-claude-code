import { describe, expect, it } from 'vitest'
import { DEFAULT_SLEEP_MINUTES, type SleepFacts, dueToSleep, sleepMinutes } from './IdleSleep'

const quiet: SleepFacts = {
  idleProcess: true,
  resumable: true,
  waiting: 0,
  queued: 0,
  owed: false,
  helpers: false,
  moving: false,
  mods: false,
  lastActive: 0,
}
const later = 30 * 60_000

describe('dueToSleep', () => {
  it('lets go of a quiet tab once the delay is over, not before', () => {
    expect(dueToSleep(quiet, later, 30)).toBe(true)
    expect(dueToSleep(quiet, later - 1, 30)).toBe(false)
  })

  it('never, with 0 minutes', () => {
    expect(dueToSleep(quiet, later * 100, 0)).toBe(false)
  })

  it.each<[string, Partial<SleepFacts>]>([
    ['no process, or a turn going', { idleProcess: false }],
    ['nothing on disk to resume', { resumable: false }],
    ['a permission waiting', { waiting: 1 }],
    ['a queued message', { queued: 1 }],
    ['a carry-on owed', { owed: true }],
    ['background agents at work', { helpers: true }],
    ['a move pending', { moving: true }],
    ['a mod showing something', { mods: true }],
  ])('keeps a tab with %s', (_, change) => {
    expect(dueToSleep({ ...quiet, ...change }, later * 10, 30)).toBe(false)
  })
})

describe('sleepMinutes', () => {
  it('takes a number of minutes, 0 included, and falls back on the default', () => {
    expect(sleepMinutes(5)).toBe(5)
    expect(sleepMinutes(0)).toBe(0)
    expect(sleepMinutes(-1)).toBe(DEFAULT_SLEEP_MINUTES)
    expect(sleepMinutes('10')).toBe(DEFAULT_SLEEP_MINUTES)
    expect(sleepMinutes(undefined)).toBe(DEFAULT_SLEEP_MINUTES)
  })
})
