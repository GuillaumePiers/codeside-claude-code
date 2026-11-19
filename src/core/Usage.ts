/**
 * The CLI's answer to `get_usage`, folded into the panel's `usage` message. Ported from ClaudeUsage.kt.
 *
 * rate_limits.five_hour / seven_day carry `utilization` (per cent) and `resets_at`; they are null on an
 * API key or before the first answer. session.model_usage.<model>.contextWindow is the context window.
 */
interface Window {
  percent: number
  resets: string
}

const windowOf = (value: unknown): Window | undefined => {
  const window = value as { utilization?: unknown; resets_at?: unknown } | null | undefined
  const percent = Number(window?.utilization)
  if (window?.utilization == null || !Number.isFinite(percent)) return undefined
  return { percent: Math.trunc(percent), resets: typeof window.resets_at === 'string' ? window.resets_at : '' }
}

export const parseUsage = (usage: Record<string, unknown>): Record<string, unknown> => {
  const limits = usage.rate_limits as Record<string, unknown> | null | undefined
  const session = limits ? windowOf(limits.five_hour) : undefined
  const week = limits ? windowOf(limits.seven_day) : undefined

  const models = ((usage.session as Record<string, unknown> | undefined)?.model_usage ?? {}) as Record<string, { contextWindow?: unknown }>
  // 0 is left out: the panel would divide by it.
  const windows = Object.values(models).map((m) => Number(m?.contextWindow)).filter((n) => Number.isFinite(n) && n > 0)
  const contextWindow = windows.length > 0 ? Math.max(...windows) : undefined

  return {
    ...(session ? { session } : {}),
    ...(week ? { week } : {}),
    ...(contextWindow ? { contextWindow } : {}),
  }
}
