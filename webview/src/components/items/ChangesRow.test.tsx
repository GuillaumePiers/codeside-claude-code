import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, it } from 'vitest'
import type { ChangesItem, FileChange } from '../../feed/types'
import { OpenDiffContext } from '../../hooks/useOpenFile'
import { ChangesRow } from './ChangesRow'

const file = (path: string, extra: Pick<FileChange, 'uncounted' | 'revert'> = {}): FileChange => ({
  path,
  shown: path,
  firstCall: 'call-1',
  added: 1,
  removed: 1,
  created: false,
  edits: [{ kind: 'patch', hunks: [{ oldStart: 1, newStart: 1, lines: ['-a', '+b'] }] }],
  ...extra,
})

const undiffed = (path: string): FileChange => {
  const { edits: _, ...rest } = file(path, { uncounted: true })
  return rest
}

const diffButtons = (item: ChangesItem, withDiff: boolean): string[] => {
  const html = renderToStaticMarkup(
    <OpenDiffContext.Provider value={withDiff ? () => {} : null}>
      <ChangesRow item={item} />
    </OpenDiffContext.Provider>,
  )
  return [...html.matchAll(/aria-label="Compare with before the turn: ([^"]+)"/g)].map((match) => match[1])
}

describe('ChangesRow diff button', () => {
  const item: ChangesItem = {
    id: 'list',
    kind: 'changes',
    files: [file('a.ts'), undiffed('b.ts'), file('c.ts', { revert: 'reverted' })],
  }

  it('offers the diff on a file with its edits, not on one without or one put back', () => {
    expect(diffButtons(item, true)).toEqual(['a.ts'])
  })

  it('offers nothing where the shell has no diff', () => {
    expect(diffButtons(item, false)).toEqual([])
  })
})
