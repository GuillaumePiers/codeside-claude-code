import { describe, expect, it } from 'vitest'
import { AlertThrottle, SOUND_FILES } from './Sounds'

describe('AlertThrottle', () => {
  it('refuses unknown sounds', () => {
    expect(new AlertThrottle().allow('nope', 0)).toBe(false)
  })

  it('keeps a near-simultaneous sound only when it is more alarming', () => {
    const throttle = new AlertThrottle()
    expect(throttle.allow('turnFinished', 1000)).toBe(true)
    expect(throttle.allow('turnFinished', 1100)).toBe(false)
    expect(throttle.allow('permission', 1200)).toBe(true)
    expect(throttle.allow('plan', 1300)).toBe(false)
    expect(throttle.allow('trouble', 1300)).toBe(true)
  })

  it('lets anything through once the gap has passed', () => {
    const throttle = new AlertThrottle()
    expect(throttle.allow('trouble', 1000)).toBe(true)
    expect(throttle.allow('turnFinished', 1400)).toBe(true)
  })

  it('has a file for every sound', () => {
    for (const file of Object.values(SOUND_FILES)) expect(file).toMatch(/\.wav$/)
  })
})
