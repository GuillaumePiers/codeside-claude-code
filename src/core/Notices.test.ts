import { describe, expect, it } from 'vitest'
import { NOTICE_LANGUAGES, notices } from './Notices'

describe('notices', () => {
  it('has every notice in every language', () => {
    const keys = Object.keys(notices('en')).sort()
    for (const language of NOTICE_LANGUAGES) expect(Object.keys(notices(language)).sort(), language).toEqual(keys)
  })

  it('speaks the panel language, by its id or the editor short code, and English otherwise', () => {
    expect(notices('fr').queueTitle).toBe('File de scénarios')
    expect(notices('fr-CA').queueTitle).toBe('File de scénarios')
    expect(notices('zh-cn').queueTitle).toBe(notices('zh-Hans').queueTitle)
    expect(notices('xx').queueTitle).toBe('Scenario queue')
  })
})
