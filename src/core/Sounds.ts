/**
 * The panel's sound alerts (ported from the plugin's AlertSounds.kt).
 *
 * The page decides when a sound is due and sends its name; the extension decides whether it is heard
 * (the "only if away" rule needs to know whether VSCode's window and the panel are in view) and then
 * hands it back to the page to play: the extension host has no audio of its own, the webview does.
 */

/** Ordered from the most alarming to the most everyday: the order decides which of two near-simultaneous sounds is kept. */
export const SOUND_FILES: Record<string, string> = {
  trouble: 'trouble.wav',
  rateLimit: 'rate-limit.wav',
  extraUsage: 'extra-usage.wav',
  permission: 'permission.wav',
  question: 'question.wav',
  plan: 'plan.wav',
  turnFinished: 'turn-finished.wav',
}

const RANKS = Object.keys(SOUND_FILES)

/** Two sounds within this gap: the second one plays only if it is more important than the first. */
const MIN_GAP_MS = 400

export class AlertThrottle {
  private lastAt = 0
  private lastRank = Number.MAX_SAFE_INTEGER

  allow(id: string, now: number): boolean {
    const rank = RANKS.indexOf(id)
    if (rank < 0) return false
    if (now - this.lastAt < MIN_GAP_MS && rank >= this.lastRank) return false
    this.lastAt = now
    this.lastRank = rank
    return true
  }
}
