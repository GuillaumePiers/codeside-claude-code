import { describe, expect, it } from 'vitest'
import { kindOfPath } from './reference'

describe('picture formats', () => {
  it('name a path a picture by its extension, in any case', () => {
    expect(kindOfPath('design/sheet.BMP')).toBe('img')
    expect(kindOfPath('shots/a.jpeg')).toBe('img')
    expect(kindOfPath('docs/scan.tif')).toBe('file')
  })
})
