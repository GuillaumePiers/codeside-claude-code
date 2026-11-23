import { describe, expect, it } from 'vitest'
import { textScale } from './vscodeHost'

describe('textScale', () => {
  it('scales against the design size', () => {
    expect(textScale(13)).toBe(1)
    expect(textScale(26)).toBe(2)
  })

  it('stays within bounds', () => {
    expect(textScale(4)).toBe(0.6)
    expect(textScale(60)).toBe(2.5)
  })
})
