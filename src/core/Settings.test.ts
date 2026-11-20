import { describe, expect, it } from 'vitest'
import { DEFAULTS, Settings, type SettingsData } from './Settings'

describe('Settings', () => {
  it('starts from the defaults, then from what the store kept', () => {
    expect(new Settings().value).toEqual(DEFAULTS)
    expect(new Settings({ get: () => ({ theme: 'dark' }), set: () => {} }).value).toEqual({ ...DEFAULTS, theme: 'dark' })
  })

  it('writes every change to the store', () => {
    const written: SettingsData[] = []
    const settings = new Settings({ get: () => undefined, set: (value) => written.push(value) })
    settings.update({ textSize: 14 })
    settings.update({ language: 'fr' })
    expect(written.at(-1)).toEqual({ ...DEFAULTS, textSize: 14, language: 'fr' })
  })

  it('starts a new tab on what is pinned for new tabs, otherwise on the last choice', () => {
    const settings = new Settings()
    settings.update({ model: 'sonnet', effort: 'high', mode: 'plan' })
    expect(settings.starting).toEqual({ model: 'sonnet', effort: 'high', mode: 'plan' })
    settings.update({ newTabModel: 'opus', newTabEffort: 'low' })
    expect(settings.starting).toEqual({ model: 'opus', effort: 'low', mode: 'plan' })
  })
})
