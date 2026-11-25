import { describe, expect, it } from 'vitest'
import { en } from '../i18n/en'
import { ACHIEVEMENTS, ACHIEVEMENT_GROUPS, wordsOf } from './catalogue'
import { ACHIEVEMENT_ICONS } from './icons'

describe('the catalogue', () => {
  it('has an icon for every one of them', () => {
    for (const spec of ACHIEVEMENTS) expect(ACHIEVEMENT_ICONS[spec.id], spec.id).toBeTruthy()
  })
})

describe('the words on a card', () => {
  it('never says the line the card already shows underneath', () => {
    for (const spec of ACHIEVEMENTS) {
      expect(wordsOf(en.stats, spec.id).hint, spec.id).not.toMatch(/tier/i)
      expect(wordsOf(en.stats, spec.id).hint, spec.id).not.toMatch(/wants/i)
    }
  })

  it('gives every achievement a name of its own, so no two cards read alike', () => {
    const names = ACHIEVEMENTS.map((spec) => wordsOf(en.stats, spec.id).name)
    expect(new Set(names).size).toBe(names.length)
  })

  it('has words for every achievement and group, and none for an id the catalogue does not hold', () => {
    expect(Object.keys(en.stats.items).sort()).toEqual(ACHIEVEMENTS.map((spec) => spec.id).sort())
    expect(Object.keys(en.stats.groups).sort()).toEqual(ACHIEVEMENT_GROUPS.map((group) => group.id).sort())
  })
})
