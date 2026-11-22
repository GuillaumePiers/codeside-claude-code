import type { Scenario, ScenarioSchedule } from '../../../webview/src/protocol'
import { MachineFile } from './MachineFile'
import { claimHour, keepOnly, put, readSchedules, remove, settle } from './ScheduleRules'

/**
 * A project's scheduled hours, on the machine beside its runs: `~/.codeside/scenario-schedules/<project>/schedules.json`.
 * Ported from ScheduleStore.kt. Not in the repository: "this one, every morning, on my checkout" is one
 * person's arrangement. A missing file is no hours; one that cannot be read is not, and is never written over.
 */
export class ScheduleStore {
  private readonly disk: MachineFile

  constructor(root: string, workingDirectory: string | undefined, log: (line: string) => void = () => {}) {
    this.disk = new MachineFile(root, 'scenario-schedules', workingDirectory, 'schedules.json', log)
  }

  get file(): string {
    return this.disk.file
  }

  stored(): ScenarioSchedule[] | undefined {
    return this.disk.underLock(() => this.read())
  }

  put(hour: ScenarioSchedule): boolean {
    return this.edited((list) => put(list, hour))
  }

  remove(id: string): boolean {
    return this.edited((list) => remove(list, id))
  }

  /** The hours as the disk has them once those of deleted scenarios are gone; undefined when unreadable. */
  keepOnly(project: Scenario[] | undefined, user: Scenario[] | undefined): ScenarioSchedule[] | undefined {
    return this.change((list) => keepOnly(list, project, user))
  }

  /** Take an hour in the file before anything starts; undefined when it was not there to take. */
  claimHour(id: string, expected: number, taken: ScenarioSchedule): ScenarioSchedule[] | undefined {
    return this.disk.underLock(() => {
      const current = this.read()
      if (!current) return undefined
      const claimed = claimHour(current, id, expected, taken)
      return claimed && this.disk.write(claimed) ? claimed : undefined
    })
  }

  /** Write down how the hour went, read afresh: somebody may have changed the list while it was raised. */
  settle(id: string, dueAt: number, firedAt: number, ran: boolean): void {
    this.change((list) => settle(list, id, dueAt, firedAt, ran))
  }

  private change(edit: (list: ScenarioSchedule[]) => ScenarioSchedule[]): ScenarioSchedule[] | undefined {
    return this.disk.underLock(() => {
      const current = this.read()
      if (!current) return undefined
      const wanted = edit(current)
      return wanted === current || !this.disk.write(wanted) ? current : wanted
    })
  }

  private edited(edit: (list: ScenarioSchedule[]) => ScenarioSchedule[]): boolean {
    return this.disk.underLock(() => {
      const current = this.read()
      if (!current) return false
      const wanted = edit(current)
      return wanted === current || this.disk.write(wanted)
    })
  }

  private read(): ScenarioSchedule[] | undefined {
    const stored = this.disk.read()
    if (stored.kind === 'missing') return []
    if (stored.kind !== 'json') return undefined
    const list = readSchedules(stored.value)
    // Hours named on reading are written back once, so the next read gives them the same names.
    if (list && Array.isArray(stored.value) && list.some((hour, at) => (stored.value as Record<string, unknown>[])[at]?.id !== hour.id)) this.disk.write(list)
    return list
  }
}
