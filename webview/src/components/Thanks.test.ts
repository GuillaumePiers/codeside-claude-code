import { en } from '../i18n/en'
import { describe, expect, it } from 'vitest'
import { countsAsThanks, SHARE, shareText, THANKS_LINKS, thanksMenu, thanksUrl, TIP } from './Thanks'

const MENU = thanksMenu(en, false)

describe('the thanks menu', () => {
  it('has something behind every entry - an entry that does nothing is a dead button', () => {
    for (const option of MENU.options) {
      expect(thanksUrl(option.id) ?? (option.id === SHARE ? shareText(en) : undefined)).toBeTruthy()
    }
  })

  it('lists an entry for every address - an address nothing opens is dead in the other direction', () => {
    const opening = MENU.options.map((option) => option.id).filter((id) => id !== SHARE)
    expect(opening.sort()).toEqual(Object.keys(THANKS_LINKS).sort())
  })

  it("leads to none of the original author's pages", () => {
    expect(Object.values(THANKS_LINKS).join(' ')).not.toMatch(/mzpizote|crmapache|jetbrains/i)
    expect(MENU.options.map((option) => option.id)).toEqual([TIP, 'github', 'rate', SHARE])
  })

  it('opens nothing for an id from nowhere', () => {
    expect(thanksUrl('sponsor')).toBeUndefined()
    expect(thanksUrl('toString')).toBeUndefined()
    // Including the one that copies: it is not an address, and asking for it as one must come back empty.
    expect(thanksUrl(SHARE)).toBeUndefined()
  })

  it('says what it shares, briefly', () => {
    expect(shareText(en)).toContain('Codeside')
    expect(shareText(en)).not.toContain('/reviews')
    expect(shareText(en).length).toBeLessThan(200)
  })

  it('counts the share towards the achievement and nothing from nowhere', () => {
    expect(countsAsThanks(SHARE)).toBe(true)
    expect(countsAsThanks('github')).toBe(true)
    expect(countsAsThanks('rate')).toBe(true)
    expect(countsAsThanks(TIP)).toBe(false)
    expect(countsAsThanks('sponsor')).toBe(false)
  })

  it('answers a press on the entry that copies, because nothing else will', () => {
    const before = thanksMenu(en, false).options.find((option) => option.id === SHARE)
    const after = thanksMenu(en, true).options.find((option) => option.id === SHARE)

    expect(after?.sub).not.toBe(before?.sub)
    expect(after?.sub).toMatch(/copied/i)
  })
})
