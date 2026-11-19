import * as fs from 'node:fs'
import * as path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { tempDir } from '../__fixtures__/fakeClaude'
import { RULES_VERSION } from './Achievements'
import { SAVE_DELAY_MS, StatsLedger } from './StatsLedger'
import { decodeSnapshot } from './StatsData'

describe('StatsLedger', () => {
  let dir: string
  let file: string

  beforeEach(() => {
    dir = tempDir()
    file = path.join(dir, 'nested', 'statistics.json')
  })

  afterEach(() => {
    vi.useRealTimers()
    fs.rmSync(dir, { recursive: true, force: true })
  })

  it('starts counting now, and measures a new book against the current lines', () => {
    const ledger = new StatsLedger(undefined, () => {}, () => 42)
    expect(ledger.read((s) => [s.since, s.rulesVersion])).toEqual([42, RULES_VERSION])
  })

  it('writes a change a little later, through a temporary file', () => {
    vi.useFakeTimers()
    const ledger = new StatsLedger(file)
    ledger.update((snapshot) => (ledger.day(snapshot, 'p-1', 'one', '2026-08-25').turns = 3))
    expect(fs.existsSync(file)).toBe(false)
    vi.advanceTimersByTime(SAVE_DELAY_MS)
    expect(decodeSnapshot(fs.readFileSync(file, 'utf8'))!.projects.get('p-1')!.days.get('2026-08-25')!.turns).toBe(3)
    expect(fs.existsSync(`${file}.tmp`)).toBe(false)
  })

  it('merges what another window wrote before writing its own', () => {
    const mine = new StatsLedger(file)
    const theirs = new StatsLedger(file)
    theirs.update((snapshot) => (theirs.day(snapshot, 'p-2', 'two', '2026-08-25').turns = 7))
    theirs.dispose()
    mine.update((snapshot) => (mine.day(snapshot, 'p-1', 'one', '2026-08-25').turns = 3))
    mine.dispose()
    const book = decodeSnapshot(fs.readFileSync(file, 'utf8'))!
    expect([...book.projects.keys()].sort()).toEqual(['p-1', 'p-2'])
  })

  it('keeps an unreadable file aside rather than overwriting it', () => {
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, '{ half a book')
    const logged: string[] = []
    new StatsLedger(file, (line) => logged.push(line), () => 7)
    expect(fs.existsSync(`${file}.broken-7`)).toBe(true)
    expect(logged[0]).toContain('could not be read')
  })

  it('forgets the tiers whose lines moved, once, and keeps the rest', () => {
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, JSON.stringify({ since: 1, rules: 1, earned: { sprint: { '1': 5 }, 'first-diff': { '5': 5 } } }))
    const ledger = new StatsLedger(file)
    expect(ledger.read((s) => [...s.earned.keys()])).toEqual(['first-diff'])
  })

  it('writes down the moment each tier is first reached, and keeps it', () => {
    let now = 1_000
    const ledger = new StatsLedger(undefined, () => {}, () => now)
    ledger.update((snapshot) => {
      const day = ledger.day(snapshot, 'p-1', 'one', '2026-08-25')
      day.edits = 1
      day.tools.set('Read', 1000)
    })
    ledger.achievements('2026-08-25')
    now = 2_000
    ledger.achievements('2026-08-25')
    expect(Object.fromEntries(ledger.earnedAt('reader'))).toEqual({ 1: 1_000, 2: 1_000 })
    // A milestone keeps one moment, at the top tier.
    expect(Object.fromEntries(ledger.earnedAt('first-diff'))).toEqual({ 5: 1_000 })
  })
})
