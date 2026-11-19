import { describe, expect, it } from 'vitest'
import { ACHIEVEMENTS } from './catalogue'
import { ACHIEVEMENT_ICONS } from './icons'

describe('the catalogue', () => {
  it('has an icon for every one of them', () => {
    for (const spec of ACHIEVEMENTS) expect(ACHIEVEMENT_ICONS[spec.id], spec.id).toBeTruthy()
  })
})

describe('the words on a card', () => {
  it('never says the line the card already shows underneath', () => {
    for (const spec of ACHIEVEMENTS) {
      expect(spec.hint, spec.id).not.toMatch(/tier/i)
      expect(spec.hint, spec.id).not.toMatch(/wants/i)
    }
  })

  it('gives every achievement a name of its own, so no two cards read alike', () => {
    const names = ACHIEVEMENTS.map((spec) => spec.name)
    expect(new Set(names).size).toBe(names.length)
  })
})
