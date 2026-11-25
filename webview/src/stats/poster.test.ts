import { describe, expect, it } from 'vitest'
import { posterName } from './poster'

describe('the shared picture', () => {
  it('is named after the screen it shows and the day it was taken', () => {
    expect(posterName('statistics', '2026-08-26')).toBe('codeside-statistics-2026-08-26.png')
    expect(posterName('achievements', '2026-08-26')).toBe('codeside-achievements-2026-08-26.png')
  })

  it('names a single achievement by its id, so two of them are two files', () => {
    expect(posterName('achievement-big-diff', '2026-08-26')).toBe('codeside-achievement-big-diff-2026-08-26.png')
  })
})
