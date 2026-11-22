import { createHash } from 'node:crypto'
import type { Scenario, ScenarioRepeat, ScenarioSchedule, ScenarioScope } from '../../../webview/src/protocol'
import { newId } from './ScenarioStore'

/**
 * The arithmetic of a project's scheduled hours, away from the file and the processes. Ported from
 * ScenarioSchedule.kt (ScheduleClock) and Schedules.kt.
 */

/** How long an hour stays due after its moment; later, it was missed. */
export const GRACE_MS = 5 * 60_000

const REPEATS: readonly ScenarioRepeat[] = ['once', 'daily', 'weekdays', 'weekly']
export const normalizeRepeat = (raw: unknown): ScenarioRepeat => (REPEATS.includes(raw as ScenarioRepeat) ? (raw as ScenarioRepeat) : 'once')

const clamp = (value: number, low: number, high: number): number => Math.min(Math.max(Math.round(value), low), high)
const text = (value: unknown): string => (typeof value === 'string' ? value : '')
const scopeOf = (value: unknown): ScenarioScope => (value === 'user' ? 'user' : 'project')
const count = (value: unknown, fallback = 0): number => (typeof value === 'number' && Number.isFinite(value) ? value : fallback)

/**
 * The first moment strictly after [from] that carries the hour, moved on to a day the rhythm allows. Walked
 * by calendar day, so a day of 23 or 25 hours keeps the hour somebody meant. Machine time.
 */
export const next = (hour: Pick<ScenarioSchedule, 'at' | 'repeat' | 'weekday'>, from: number): number => {
  const minutes = clamp(hour.at, 0, 24 * 60 - 1)
  const day = new Date(from)
  day.setHours(Math.floor(minutes / 60), minutes % 60, 0, 0)
  if (day.getTime() <= from) day.setDate(day.getDate() + 1)
  const isoDay = (): number => day.getDay() || 7
  const repeat = normalizeRepeat(hour.repeat)
  const wanted = clamp(hour.weekday, 1, 7)
  for (let step = 0; step < 8; step += 1) {
    if ((repeat === 'weekdays' && isoDay() >= 6) || (repeat === 'weekly' && isoDay() !== wanted)) day.setDate(day.getDate() + 1)
    else break
  }
  // A day just moved onto keeps the wall clock: setDate leaves hours and minutes alone.
  day.setHours(Math.floor(minutes / 60), minutes % 60, 0, 0)
  return day.getTime()
}

export const due = (hour: ScenarioSchedule, now: number): boolean => hour.nextAt >= now - GRACE_MS && hour.nextAt <= now
export const missed = (hour: ScenarioSchedule, now: number): boolean => hour.nextAt >= 1 && hour.nextAt < now - GRACE_MS

/** The hour as it stands once taken: a single one goes quiet, a repeating one moves to its next moment. */
export const armed = (hour: ScenarioSchedule, firedAt: number): ScenarioSchedule =>
  normalizeRepeat(hour.repeat) === 'once' ? { ...hour, nextAt: 0 } : { ...hour, nextAt: next(hour, Math.max(firedAt, hour.nextAt)) }

/** What the hour keeps of how its moment went; undefined when a single hour that ran is done with. */
export const settled = (hour: ScenarioSchedule, dueAt: number, firedAt: number, ran: boolean): ScenarioSchedule | undefined => {
  if (ran && normalizeRepeat(hour.repeat) === 'once') return undefined
  return { ...hour, lastAt: ran ? firedAt : hour.lastAt, missedAt: ran ? 0 : dueAt }
}

/** A list as read off the disk; undefined when it is not a list at all. Hours without a name get a stable one. */
export const readSchedules = (raw: unknown): ScenarioSchedule[] | undefined => {
  if (!Array.isArray(raw)) return undefined
  const list: ScenarioSchedule[] = raw
    .filter((one): one is Record<string, unknown> => !!one && typeof one === 'object' && !Array.isArray(one))
    .map((one) => ({
      id: text(one.id),
      scenarioId: text(one.scenarioId),
      scope: scopeOf(one.scope),
      at: count(one.at),
      repeat: normalizeRepeat(one.repeat),
      weekday: count(one.weekday, 1),
      inputs: Object.fromEntries(
        Object.entries(one.inputs && typeof one.inputs === 'object' ? (one.inputs as Record<string, unknown>) : {}).filter(
          (pair): pair is [string, string] => typeof pair[1] === 'string',
        ),
      ),
      nextAt: count(one.nextAt),
      lastAt: count(one.lastAt),
      missedAt: count(one.missedAt),
    }))
  return identify(list)
}

const shortHash = (seed: string): string => createHash('sha256').update(seed).digest('hex').slice(0, 16)

export const identify = (list: ScenarioSchedule[]): ScenarioSchedule[] => {
  if (list.every((hour) => hour.id.trim())) return list
  const taken = new Set(list.map((hour) => hour.id).filter((id) => id.trim()))
  return list.map((hour) => {
    if (hour.id.trim()) return hour
    const seed = [hour.scenarioId, hour.scope, String(hour.at), hour.repeat, String(hour.weekday)].join(' ')
    let id = shortHash(seed)
    for (let attempt = 1; taken.has(id); attempt += 1) id = shortHash(`${seed} ${attempt}`)
    taken.add(id)
    return { ...hour, id }
  })
}

/** Add one, or change the one with its name; a new one is named here. */
export const put = (list: ScenarioSchedule[], hour: ScenarioSchedule): ScenarioSchedule[] => {
  const at = list.findIndex((one) => one.id.trim() && one.id === hour.id)
  if (at >= 0) return list.map((one, index) => (index === at ? { ...hour, id: one.id } : one))
  return [...list, { ...hour, id: newId() }]
}

export const remove = (list: ScenarioSchedule[], id: string): ScenarioSchedule[] => (id.trim() ? list.filter((hour) => hour.id !== id) : list)

/** Take the hour if it still stands where it was read; undefined when another window took it first. */
export const claimHour = (list: ScenarioSchedule[], id: string, expected: number, taken: ScenarioSchedule): ScenarioSchedule[] | undefined => {
  const at = list.findIndex((hour) => hour.id.trim() && hour.id === id)
  if (at < 0 || list[at].nextAt !== expected) return undefined
  return list.map((hour, index) => (index === at ? { ...hour, nextAt: taken.nextAt } : hour))
}

export const settle = (list: ScenarioSchedule[], id: string, dueAt: number, firedAt: number, ran: boolean): ScenarioSchedule[] => {
  const at = list.findIndex((hour) => hour.id.trim() && hour.id === id)
  if (at < 0) return list
  const kept = settled(list[at], dueAt, firedAt, ran)
  return kept ? list.map((hour, index) => (index === at ? kept : hour)) : list.filter((_, index) => index !== at)
}

/** Drop the hours of scenarios on neither shelf, follow a move of shelf; an unreadable shelf drops nothing. */
export const keepOnly = (list: ScenarioSchedule[], project: Scenario[] | undefined, user: Scenario[] | undefined): ScenarioSchedule[] => {
  const seen = new Map<string, Scenario[]>()
  for (const scenario of [...(project ?? []), ...(user ?? [])]) seen.set(scenario.id, [...(seen.get(scenario.id) ?? []), scenario])
  let changed = false
  const kept: ScenarioSchedule[] = []
  for (const hour of list) {
    const found = seen.get(hour.scenarioId) ?? []
    if (found.length === 1) {
      if (found[0].scope !== hour.scope) changed = true
      kept.push({ ...hour, scope: found[0].scope })
    } else if (found.length > 1 || !project || !user) kept.push(hour)
    else changed = true
  }
  return changed ? kept : list
}
