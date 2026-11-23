import { describe, expect, it } from 'vitest'
import { textSizes } from './Typography'

describe('textSizes', () => {
  it('follows the editor while no size of its own is set', () => {
    expect(textSizes(14, undefined)).toEqual({ consoleSize: 14, textSize: 0, size: 14 })
    expect(textSizes(14, 0)).toMatchObject({ textSize: 0, size: 14 })
  })

  it('draws at its own size when one is set', () => {
    expect(textSizes(14, 26)).toEqual({ consoleSize: 14, textSize: 26, size: 26 })
  })

  it('refuses sizes outside the bounds and fractional ones', () => {
    expect(textSizes(13, 40).textSize).toBe(0)
    expect(textSizes(13, 7).textSize).toBe(0)
    expect(textSizes(13, 12.5).textSize).toBe(0)
  })

  it('falls back to the design size without a usable editor size', () => {
    expect(textSizes(undefined, undefined)).toMatchObject({ consoleSize: 13, size: 13 })
    expect(textSizes(-3, undefined).consoleSize).toBe(13)
  })

})
