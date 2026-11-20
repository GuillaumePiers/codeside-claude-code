import { describe, expect, it } from 'vitest'
import { parseUsage } from './Usage'

describe('parseUsage', () => {
  it('reads both windows, truncated, and the largest context window', () => {
    expect(
      parseUsage({
        rate_limits: {
          five_hour: { utilization: 42.9, resets_at: '2026-11-20T00:00:00Z' },
          seven_day: { utilization: 7, resets_at: null },
        },
        session: { model_usage: { a: { contextWindow: 200000 }, b: { contextWindow: 1000000 }, c: { contextWindow: 0 } } },
      }),
    ).toEqual({
      session: { percent: 42, resets: '2026-11-20T00:00:00Z' },
      week: { percent: 7, resets: '' },
      contextWindow: 1000000,
    })
  })

  it('leaves out what an API key or a first answer does not have', () => {
    expect(parseUsage({ rate_limits: null })).toEqual({})
    expect(parseUsage({ rate_limits: { five_hour: null, seven_day: { utilization: 'n/a' } } })).toEqual({})
    expect(parseUsage({ session: { model_usage: { a: { contextWindow: 0 } } } })).toEqual({})
  })
})
