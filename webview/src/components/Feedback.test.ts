import { LOCALES } from '../i18n'
import { DICTIONARIES } from '../i18n/all'
import { describe, expect, it } from 'vitest'
import { FEEDBACK_WAYS, bareAddress } from './Feedback'
import { ISSUES_URL } from './thanksLinks'

describe('the way a change gets in', () => {
  it("leads to the project's issue tracker and nowhere else", () => {
    expect(FEEDBACK_WAYS.map((way) => way.url)).toEqual([ISSUES_URL])
    expect(ISSUES_URL).toMatch(/^https:\/\/gitlab\.gpierson\.fr\/.+\/-\/issues$/)
  })

  it('says something on the card in every language', () => {
    for (const { id } of LOCALES) {
      const way = DICTIONARIES[id].feedback.ways.issue
      expect(way.title, id).toBeTruthy()
      expect(way.body, id).toBeTruthy()
    }
  })

  it("names none of the original author's pages in any language", () => {
    for (const { id } of LOCALES) {
      const text = JSON.stringify(DICTIONARIES[id].feedback)
      expect(text, id).not.toMatch(/ko-fi|github/i)
    }
  })
})

describe('the address under a card', () => {
  it('drops the scheme, as a person would read it', () => {
    expect(bareAddress('https://example.com/a/-/issues')).toBe('example.com/a/-/issues')
    expect(bareAddress('http://example.com/a')).toBe('example.com/a')
  })

  it('drops a trailing slash and leaves the rest alone', () => {
    expect(bareAddress('https://example.com/group/project/')).toBe('example.com/group/project')
  })
})
