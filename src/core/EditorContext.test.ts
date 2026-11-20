import { describe, expect, it } from 'vitest'
import { descriptor, reminder } from './EditorContext'

describe('EditorContext', () => {
  const MAYBE = 'This may or may not be related to the current task.'

  it("writes the CLI's own note for an open file", () => {
    expect(reminder({ path: 'src/a.ts', name: 'a.ts' })).toBe(
      `<system-reminder>\nThe user opened the file src/a.ts in the IDE. ${MAYBE}\n</system-reminder>`,
    )
  })

  it('includes the selected text', () => {
    expect(reminder({ path: 'a.ts', name: 'a.ts', selection: { startLine: 3, endLine: 5, text: 'x\ny' } })).toBe(
      `<system-reminder>\nThe user selected the lines 3 to 5 from a.ts:\nx\ny\n\n${MAYBE}\n</system-reminder>`,
    )
  })

  it('names a long selection by its lines only', () => {
    const note = reminder({ path: 'a.ts', name: 'a.ts', selection: { startLine: 1, endLine: 900 } })
    expect(note).toContain('The user selected the lines 1 to 900 from a.ts in the IDE - too long to include here')
    expect(note).toContain(MAYBE)
  })

  it('draws the chip without the selected text', () => {
    expect(descriptor({ path: 'a.ts', name: 'a.ts' })).toEqual({ path: 'a.ts', name: 'a.ts' })
    expect(descriptor({ path: 'a.ts', name: 'a.ts', selection: { startLine: 2, endLine: 4, text: 'secret' } })).toEqual({
      path: 'a.ts',
      name: 'a.ts',
      from: 2,
      to: 4,
    })
  })
})
