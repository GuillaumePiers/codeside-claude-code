import { describe, expect, it } from 'vitest'
import { aliveLines, codeOf, codeOfError, cutLines, detailOf, forPreview, isUuid, refusalOf, refusalOfError, waitsOnUnread } from './Rewind'

const line = (uuid: string, parent: string | null, type = 'user', extra: Record<string, unknown> = {}): string =>
  JSON.stringify({ parentUuid: parent, type, uuid, ...extra })
const mark = (leaf?: string): string => JSON.stringify({ type: 'last-prompt', ...(leaf ? { leafUuid: leaf } : {}), rewound: true })

describe('cutLines', () => {
  it('leaves a transcript never rewound alone', () => {
    expect(cutLines([line('u1', null), line('a1', 'u1', 'assistant')])).toBeUndefined()
  })

  it('takes out what a rewind dropped, and keeps what came after it', () => {
    const lines = [
      line('u1', null),
      line('a1', 'u1', 'assistant'),
      line('u2', 'a1'),
      line('a2', 'u2', 'assistant'),
      JSON.stringify({ type: 'custom-title', customTitle: 'kept' }),
      mark('a1'),
      line('u3', 'a1'),
      line('late', 'a2', 'assistant'),
    ]
    expect([...cutLines(lines)!].sort()).toEqual([2, 3, 7])
    expect(aliveLines(lines).map((l) => (JSON.parse(l) as { uuid?: string }).uuid ?? 'other')).toEqual(['u1', 'a1', 'other', 'other', 'u3'])
  })

  it('takes everything before the mark when the very first message was dropped', () => {
    const lines = [line('u1', null), line('a1', 'u1', 'assistant'), mark(), line('u2', null)]
    expect([...cutLines(lines)!].sort()).toEqual([0, 1])
  })
})

describe('the CLI\'s answers', () => {
  it('reads a dry run of rewind_files', () => {
    expect(codeOf({ canRewind: true, filesChanged: ['/p/a.ts', ' '], insertions: 3, deletions: 1 })).toEqual({
      state: 'ready', files: ['/p/a.ts'], count: 1, insertions: 3, deletions: 1,
    })
    expect(codeOf({ canRewind: true, filesChanged: [] })).toEqual({ state: 'none' })
    expect(codeOf({ canRewind: false, error: 'File rewinding is not enabled for this session' })).toEqual({ state: 'notTracked' })
    expect(codeOf({ canRewind: false, error: 'No file checkpoint found for message' })).toEqual({ state: 'noCheckpoint' })
    expect(codeOf({ canRewind: false, error: 'odd' })).toEqual({ state: 'unavailable', detail: 'odd' })
    expect(codeOfError('Unknown subtype rewind_files')).toEqual({ state: 'notTracked' })
    expect(detailOf({ state: 'off' })).toBe('off')
    expect(detailOf({ state: 'unavailable', detail: 'x' })).toBe('x')
  })

  it('words a refusal the way the dialog says it', () => {
    expect(refusalOf('turn_running')).toBe('busy')
    expect(refusalOf('target_not_found')).toBe('gone')
    expect(refusalOf('unseen_later_turn')).toBe('moved')
    expect(refusalOf('target_splits_tool_call')).toBe('midCall')
    expect(refusalOf('persist_failed')).toBe('notSaved')
    expect(refusalOf('whatever')).toBe('other')
    expect(refusalOfError('no live session', true)).toBe('noProcess')
    expect(refusalOfError('gone', true)).toBe('ended')
    expect(refusalOfError('Unknown control request')).toBe('unsupported')
    expect(waitsOnUnread({ reason: 'commands_queued' })).toBe(true)
    expect(waitsOnUnread({ reason: 'turn_running' })).toBe(false)
  })

  it('says the files from the project, or from ~', () => {
    const code = forPreview({ state: 'ready', files: ['/p/src/a.ts', '/home/me/.claude/x.md', '/etc/z'], count: 3, insertions: 0, deletions: 0 }, '/p', '/home/me')
    expect(code).toMatchObject({ files: ['src/a.ts', '~/.claude/x.md', '/etc/z'], count: 3 })
    expect(forPreview({ state: 'none' }, '/p')).toEqual({ state: 'none' })
  })

  it('takes only a uuid as a message\'s name', () => {
    expect(isUuid('11111111-2222-4333-8444-555555555555')).toBe(true)
    expect(isUuid('../etc')).toBe(false)
  })
})
