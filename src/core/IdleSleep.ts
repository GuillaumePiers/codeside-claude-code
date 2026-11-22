/**
 * Letting go of the CLI processes of tabs nobody has used for a while: the next message starts the process again
 * with --resume on the same transcript. Only a tab with nothing standing is let go - nothing that lives in the
 * process alone and would be lost with it.
 */
export const DEFAULT_SLEEP_MINUTES = 30

export interface SleepFacts {
  /** A process is up and the tab is not in a turn. */
  idleProcess: boolean
  /** The conversation is on disk, so --resume has something to read. */
  resumable: boolean
  /** Permissions, plans and questions the CLI waits on. */
  waiting: number
  queued: number
  /** A carry-on is owed (see CarryOns.ts). */
  owed: boolean
  /** Background agents still at work. */
  helpers: boolean
  /** An account move, a relaunch or a restart is pending. */
  moving: boolean
  /** A mod shows a status or panes, which go with the process. */
  mods: boolean
  /** The last thing heard or done in the tab, in ms. */
  lastActive: number
}

export const dueToSleep = (tab: SleepFacts, now: number, minutes: number): boolean =>
  minutes > 0 &&
  tab.idleProcess &&
  tab.resumable &&
  tab.waiting === 0 &&
  tab.queued === 0 &&
  !tab.owed &&
  !tab.helpers &&
  !tab.moving &&
  !tab.mods &&
  now - tab.lastActive >= minutes * 60_000

/** A setting read as given: a number of minutes, 0 for never; anything else is the default. */
export const sleepMinutes = (value: unknown): number =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : DEFAULT_SLEEP_MINUTES
