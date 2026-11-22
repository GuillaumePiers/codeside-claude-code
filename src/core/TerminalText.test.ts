import { describe, expect, it } from 'vitest'
import { MAX_TERMINAL_CHARS, terminalBlock } from './TerminalText'

describe('terminalBlock', () => {
  it('fences the selection, without its trailing blank lines', () => {
    expect(terminalBlock('$ pnpm test\r\nFAIL a.test.ts\n\n  ', 'en')).toBe('```text\n$ pnpm test\nFAIL a.test.ts\n```')
  })

  it('says nothing for an empty selection', () => {
    expect(terminalBlock(' \n\t', 'en')).toBeUndefined()
  })

  it('makes the fence longer than the backticks inside', () => {
    expect(terminalBlock('see ```js\nx\n```', 'en')).toBe('````text\nsee ```js\nx\n```\n````')
  })

  it('keeps the end past the cap, from a whole line, and says what was cut', () => {
    const line = `${'x'.repeat(99)}\n`
    const text = `${line.repeat(300)}FAIL at the end`
    const lines = (terminalBlock(text, 'fr') ?? '').split('\n')
    expect(lines[1]).toMatch(/^… \d+ caractères plus haut coupés$/)
    expect(lines[2]).toBe('x'.repeat(99))
    expect(lines.at(-2)).toBe('FAIL at the end')
    const cut = Number(lines[1]?.match(/\d+/)?.[0])
    expect(text.length - cut).toBeLessThanOrEqual(MAX_TERMINAL_CHARS)
    expect(lines.slice(2, -1).join('\n')).toBe(text.slice(cut))
  })
})
