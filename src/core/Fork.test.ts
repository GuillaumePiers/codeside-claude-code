import * as fs from 'node:fs'
import * as path from 'node:path'
import { describe, expect, it } from 'vitest'
import { tempDir } from './__fixtures__/fakeClaude'
import { inheritedUuids, resolveFork, seamEvent } from './Fork'

/** A transcript as the CLI writes it: parentUuid first. */
const line = (uuid: string, parent: string | null, extra: Record<string, unknown> = {}): string =>
  JSON.stringify({ parentUuid: parent, isSidechain: false, type: 'user', uuid, ...extra })

const transcript = (...lines: string[]): string => {
  const file = path.join(tempDir(), 'source.jsonl')
  fs.writeFileSync(file, [JSON.stringify({ type: 'summary' }), ...lines].join('\n') + '\n')
  return file
}

describe('resolveFork', () => {
  const file = transcript(
    line('u1', null),
    line('a1', 'u1', { type: 'assistant' }),
    line('u2', 'a1'),
    line('s1', 'u2', { type: 'system', subtype: 'api_error' }),
    line('side', 's1', { isSidechain: true }),
  )

  it('carries all of a conversation, up to its last line the CLI resumes from', () => {
    expect(resolveFork(file, 'src', 'Title')).toEqual({ origin: { source: 'src', title: 'Title', cut: false, at: 'u2' }, missed: false })
  })

  it('stops short of a chosen message', () => {
    expect(resolveFork(file, 'src', 'T', 'u2').origin).toEqual({ source: 'src', title: 'T', cut: true, at: 'a1' })
  })

  it('carries nothing when forked from the first message', () => {
    expect(resolveFork(file, 'src', 'T', 'u1').origin).toEqual({ source: 'src', title: 'T', cut: true, at: undefined })
  })

  it('carries all, and says so, when the message is not there', () => {
    expect(resolveFork(file, 'src', 'T', 'nope')).toEqual({ origin: { source: 'src', title: 'T', cut: false, at: 'u2' }, missed: true })
  })

  it('carries nothing without a transcript', () => {
    expect(resolveFork(undefined, 'src', 'T')).toEqual({ origin: { source: 'src', title: 'T', cut: false }, missed: false })
  })

  it('names the chain a fork inherits, and the seam that marks its own part', () => {
    expect([...inheritedUuids(file, 'a1')].sort()).toEqual(['a1', 'u1'])
    expect(inheritedUuids(file, undefined).size).toBe(0)
    expect(seamEvent({ source: 's', title: 't', cut: true, at: 'x' })).toEqual({ type: 'fork_seam', source: 's', title: 't', cut: true })
  })
})
