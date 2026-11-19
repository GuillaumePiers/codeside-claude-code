import * as fs from 'node:fs'
import * as path from 'node:path'
import { ACHIEVEMENTS, type AchievementState, RULES_VERSION, TIERS, evaluate, forgottenSince } from './Achievements'
import { type DayRecord, StatsSnapshot, decodeSnapshot, emptyDay, encodeSnapshot, localDate } from './StatsData'

/**
 * The statistics' memory for the whole machine: every project's days and every achievement's tiers, in
 * one JSON file (the extension's global storage). Ported from StatsLedger.kt.
 *
 * Changes are written a little later rather than at once, folded with whatever else happens meanwhile.
 * Before writing, the file is read again and merged: two VSCode windows each keep a copy in memory and
 * write the same file, and overwriting would lose the other window's evening.
 */
export const SAVE_DELAY_MS = 15_000

export class StatsLedger {
  private snapshot: StatsSnapshot
  /** The text last written or read: what tells a file changed by another window from ours. */
  private lastSeen = ''
  private dirty = false
  private timer: ReturnType<typeof setTimeout> | undefined

  constructor(
    /** Where the book lives; in memory only when absent. */
    private readonly file: string | undefined,
    private readonly log: (line: string) => void = () => {},
    private readonly clock: () => number = Date.now,
  ) {
    this.snapshot = this.load()
    if (this.snapshot.since === 0) {
      this.snapshot.since = this.clock()
      this.dirty = true
    }
    if (this.recalibrate()) this.dirty = true
  }

  /** The lines of some achievements moved since the book was last measured: what stood against them is forgotten, once. */
  private recalibrate(): boolean {
    if (this.snapshot.rulesVersion >= RULES_VERSION) return false
    for (const id of forgottenSince(this.snapshot.rulesVersion)) this.snapshot.earned.delete(id)
    this.snapshot.rulesVersion = RULES_VERSION
    return true
  }

  read<T>(block: (snapshot: StatsSnapshot) => T): T {
    return block(this.snapshot)
  }

  update<T>(block: (snapshot: StatsSnapshot) => T): T {
    const result = block(this.snapshot)
    this.dirty = true
    this.snapshot.daysChanged()
    this.scheduleSave()
    return result
  }

  /** One project's record for one day, made if it is not there yet. Call inside [update]. */
  day(snapshot: StatsSnapshot, projectKey: string, projectName: string, date: string): DayRecord {
    const project = snapshot.project(projectKey, projectName)
    let record = project.days.get(date)
    if (!record) {
      record = emptyDay()
      project.days.set(date, record)
    }
    record.updatedAt = this.clock()
    return record
  }

  /**
   * Where every achievement stands. The moment each tier is first seen reached is written down here, so
   * "earned lately" holds even for a tier crossed while the tab was not open.
   */
  achievements(today: string): AchievementState[] {
    const now = this.clock()
    const floors = new Map([...this.snapshot.earned].map(([id, tiers]) => [id, Math.max(0, ...tiers.keys())]))
    const states = evaluate(this.snapshot, today, floors)
    let changed = false
    for (const state of states) {
      if (state.tier === 0) continue
      const definition = ACHIEVEMENTS.find((d) => d.id === state.id)!
      let tiers = this.snapshot.earned.get(state.id)
      if (!tiers) {
        tiers = new Map()
        this.snapshot.earned.set(state.id, tiers)
      }
      // A milestone lights every tier at once, and the moment worth keeping is the one.
      const reached = definition.milestone !== undefined ? [TIERS] : Array.from({ length: state.tier }, (_, i) => i + 1)
      for (const tier of reached) {
        if (!tiers.has(tier)) {
          tiers.set(tier, now)
          changed = true
        }
      }
    }
    if (changed) {
      this.dirty = true
      this.scheduleSave()
    }
    return states
  }

  earnedAt(id: string): Map<number, number> {
    return this.snapshot.earned.get(id) ?? new Map<number, number>()
  }

  private scheduleSave(): void {
    if (!this.file || this.timer) return
    this.timer = setTimeout(() => {
      this.timer = undefined
      this.save()
    }, SAVE_DELAY_MS)
    // A pending save must not keep the process alive; dispose() writes what is left.
    this.timer.unref?.()
  }

  /** Puts the book on disk: merged with what another window wrote since, then through a temporary file and a rename. */
  save(): void {
    if (!this.file || !this.dirty) return
    // Tiers crossed since the last look get their moment now, not whenever the tab is next opened.
    this.achievements(localDate(this.clock()))
    if (this.timer) clearTimeout(this.timer)
    this.timer = undefined
    const onDisk = this.readFile()
    if (onDisk !== undefined && onDisk !== this.lastSeen) {
      const theirs = decodeSnapshot(onDisk)
      if (theirs) this.snapshot = this.snapshot.mergedWith(theirs, forgottenSince)
    }
    this.dirty = false
    const text = encodeSnapshot(this.snapshot)
    this.lastSeen = text
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true })
      const temporary = `${this.file}.tmp`
      fs.writeFileSync(temporary, text)
      fs.renameSync(temporary, this.file)
    } catch (error) {
      this.log(`the statistics could not be written: ${(error as NodeJS.ErrnoException).code ?? 'unknown failure'}`)
      this.dirty = true
    }
  }

  private load(): StatsSnapshot {
    const text = this.readFile()
    if (text === undefined) return new StatsSnapshot()
    const decoded = decodeSnapshot(text)
    if (!decoded) {
      // Not ours to understand - perhaps half-written by a crash. Kept aside rather than overwritten.
      this.log('the statistics file could not be read; starting afresh and keeping it aside')
      try {
        fs.renameSync(this.file!, `${this.file}.broken-${this.clock()}`)
      } catch {
        // Nothing more to do about it.
      }
      return new StatsSnapshot()
    }
    this.lastSeen = text
    return decoded
  }

  private readFile(): string | undefined {
    if (!this.file) return undefined
    try {
      return fs.readFileSync(this.file, 'utf8')
    } catch {
      return undefined
    }
  }

  dispose(): void {
    if (this.timer) clearTimeout(this.timer)
    this.timer = undefined
    this.save()
  }
}
