import { describe, expect, it } from 'vitest'
import { MAX_PROBLEMS, type Problem, problemsText } from './Problems'

const problem = (line: number, extra: Partial<Problem> = {}): Problem => ({
  line,
  column: 5,
  endLine: line,
  severity: 'error',
  code: 'TS2322',
  source: 'ts',
  message: "Type 'string' is not assignable to type 'number'.",
  ...extra,
})

describe('problemsText', () => {
  it('writes one problem as a sentence, on one line', () => {
    expect(problemsText([problem(12, { message: 'Bad call.\n  Overload 1 of 2 failed.' })], 'en')).toBe(
      'Fix this problem: error TS2322 (ts): Bad call. Overload 1 of 2 failed.',
    )
  })

  it('leaves out what a problem does not say', () => {
    expect(problemsText([problem(3, { severity: 'warning', code: undefined, source: undefined, message: 'Unused.' })], 'en')).toBe(
      'Fix this problem: warning: Unused.',
    )
  })

  it('lists several, errors first, in the panel\'s language', () => {
    const text = problemsText([problem(20, { severity: 'warning', code: 'no-unused-vars', source: 'eslint', message: 'x' }), problem(12), problem(4, { column: 1 })], 'fr')
    expect(text.split('\n')).toEqual([
      'Corrige les problèmes de ce fichier :',
      "- L4:1 erreur TS2322 (ts): Type 'string' is not assignable to type 'number'.",
      "- L12:5 erreur TS2322 (ts): Type 'string' is not assignable to type 'number'.",
      '- L20:5 avertissement no-unused-vars (eslint): x',
    ])
  })

  it('stops at the cap and says how many are left', () => {
    const lines = problemsText(Array.from({ length: MAX_PROBLEMS + 3 }, (_, i) => problem(i + 1)), 'en').split('\n')
    expect(lines).toHaveLength(MAX_PROBLEMS + 2)
    expect(lines.at(-1)).toBe('… and 3 more')
  })
})
