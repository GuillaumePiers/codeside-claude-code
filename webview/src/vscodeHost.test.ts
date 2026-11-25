import { describe, expect, it } from 'vitest'
import { scaleMediaText, textScale } from './vscodeHost'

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

describe('scaleMediaText', () => {
  it('counts a query’s pixel lengths in screen pixels at the scale', () => {
    expect(scaleMediaText('(max-width: 480px)', 1.5)).toBe('(max-width: 720px)')
    expect(scaleMediaText('screen and (min-width: 300.5px) and (max-height: 340px)', 2)).toBe('screen and (min-width: 601px) and (max-height: 680px)')
    expect(scaleMediaText('(max-width: 480px)', 14 / 13)).toBe('(max-width: 516.923px)')
  })

  it('leaves a query without lengths, and every query at scale 1, as written', () => {
    expect(scaleMediaText('(hover: hover)', 1.5)).toBe('(hover: hover)')
    expect(scaleMediaText('(max-width: 480px)', 1)).toBe('(max-width: 480px)')
  })
})
