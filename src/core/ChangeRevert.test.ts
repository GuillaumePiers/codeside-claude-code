import * as fs from 'node:fs'
import * as path from 'node:path'
import { describe, expect, it } from 'vitest'
import { tempDir } from './__fixtures__/fakeClaude'
import { type Edit, applyToFile, beforeTurn, bringBack, requestsOf, revert } from './ChangeRevert'

const patch = (oldStart: number, newStart: number, ...lines: string[]): Edit => ({ kind: 'patch', hunks: [{ oldStart, newStart, lines }] })

describe('revert and bringBack', () => {
  const edit = patch(2, 2, ' a', '-b', '+B', '+B2', ' c')

  it('undoes a patch, and makes it again', () => {
    expect(revert('x\na\nB\nB2\nc\n', [edit])).toEqual({ text: 'x\na\nb\nc\n' })
    expect(bringBack('x\na\nb\nc\n', [edit])).toEqual({ text: 'x\na\nB\nB2\nc\n' })
  })

  it('finds the lines when the file moved a little since', () => {
    expect(revert('new\nlines\nx\na\nB\nB2\nc\n', [edit])).toEqual({ text: 'new\nlines\nx\na\nb\nc\n' })
  })

  it('leaves a file that no longer holds the turn\'s lines alone', () => {
    expect(revert('x\na\nsomething else\nc\n', [edit])).toBe('changed')
  })

  it('counts a file already as it was before as reverted', () => {
    expect(revert('a\nb\nc', [patch(1, 1, ' a', '-b', '+B', ' c')])).toEqual({ text: 'a\nb\nc' })
  })

  it('undoes a creation by deleting the file, only if it is untouched', () => {
    expect(revert('made\n', [{ kind: 'create', content: 'made\n' }])).toBe('delete')
    expect(revert('made and edited\n', [{ kind: 'create', content: 'made\n' }])).toBe('changed')
  })

  it('keeps the end of the file as the hunk says', () => {
    const bare = patch(1, 1, ' a', '-b', '\\ No newline at end of file', '+b', '+c', '\\ No newline at end of file')
    expect(revert('a\nb\nc', [bare])).toEqual({ text: 'a\nb' })
  })
})

describe('beforeTurn', () => {
  const edits = [patch(1, 1, ' a', '-b', '+B', ' c')]

  it('reads the file as it was before the turn, from the file as it is now', () => {
    const file = path.join(tempDir(), 'f.txt')
    fs.writeFileSync(file, 'new\na\nB\nc\n')
    expect(beforeTurn(file, edits)).toEqual({ text: 'new\na\nb\nc\n', exists: true })
    expect(fs.readFileSync(file, 'utf8')).toBe('new\na\nB\nc\n')
  })

  it('gives an empty file before a creation', () => {
    const file = path.join(tempDir(), 'made.txt')
    fs.writeFileSync(file, 'made\nmore\n')
    expect(beforeTurn(file, [{ kind: 'create', content: 'made\n' }])).toEqual({ text: '', exists: true })
  })

  it('gives back a removed file, with nothing now beside it', () => {
    const file = path.join(tempDir(), 'gone.txt')
    expect(beforeTurn(file, [patch(1, 0, '-a', '-b'), { kind: 'remove' }])).toEqual({ text: 'a\nb\n', exists: false })
  })

  it('says when the file no longer holds the turn\'s lines, or is gone', () => {
    const file = path.join(tempDir(), 'f.txt')
    fs.writeFileSync(file, 'something else\n')
    expect(beforeTurn(file, edits)).toBe('changed')
    expect(beforeTurn(path.join(tempDir(), 'none.txt'), edits)).toBe('missing')
    expect(beforeTurn('relative.txt', edits)).toBe('failed')
  })
})

describe('applyToFile', () => {
  it('reverts and restores on disk', () => {
    const file = path.join(tempDir(), 'f.txt')
    fs.writeFileSync(file, 'a\nB\nc\n')
    const edits = [patch(1, 1, ' a', '-b', '+B', ' c')]
    expect(applyToFile(file, edits, false)).toBe('reverted')
    expect(fs.readFileSync(file, 'utf8')).toBe('a\nb\nc\n')
    expect(applyToFile(file, edits, true)).toBe('restored')
    expect(fs.readFileSync(file, 'utf8')).toBe('a\nB\nc\n')
  })

  it('deletes a created file, and writes it again', () => {
    const file = path.join(tempDir(), 'deep', 'new.txt')
    fs.mkdirSync(path.dirname(file))
    fs.writeFileSync(file, 'hello\n')
    const edits: Edit[] = [{ kind: 'create', content: 'hello\n' }]
    expect(applyToFile(file, edits, false)).toBe('reverted')
    expect(fs.existsSync(file)).toBe(false)
    expect(applyToFile(file, edits, false)).toBe('reverted')
    expect(applyToFile(file, edits, true)).toBe('restored')
    expect(fs.readFileSync(file, 'utf8')).toBe('hello\n')
  })

  it('writes a removed file back, and removes it again', () => {
    const file = path.join(tempDir(), 'gone.txt')
    // A removal reaches the panel as the whole file patched away, then the removal itself.
    const edits: Edit[] = [patch(1, 0, '-was'), { kind: 'remove' }]
    expect(applyToFile(file, edits, false)).toBe('reverted')
    expect(fs.readFileSync(file, 'utf8')).toBe('was\n')
    expect(applyToFile(file, edits, true)).toBe('restored')
    expect(fs.existsSync(file)).toBe(false)
  })

  it('keeps the Windows line breaks of a file it reverts and restores', () => {
    const file = path.join(tempDir(), 'a.txt')
    const edits = [patch(1, 1, ' one', '-two', '+two changed', ' three')]
    fs.writeFileSync(file, 'one\r\ntwo changed\r\nthree\r\n')
    expect(applyToFile(file, edits, false)).toBe('reverted')
    expect(fs.readFileSync(file, 'utf8')).toBe('one\r\ntwo\r\nthree\r\n')
    expect(applyToFile(file, edits, true)).toBe('restored')
    expect(fs.readFileSync(file, 'utf8')).toBe('one\r\ntwo changed\r\nthree\r\n')
  })

  it('says missing for a patched file that is gone, and failed for a relative path', () => {
    expect(applyToFile(path.join(tempDir(), 'none.txt'), [patch(1, 1, '-a', '+b')], false)).toBe('missing')
    expect(applyToFile('relative.txt', [patch(1, 1, '-a', '+b')], false)).toBe('failed')
  })
})

describe('requestsOf', () => {
  it('keeps well-formed files and drops the rest', () => {
    expect(
      requestsOf([
        { path: '/a', edits: [{ kind: 'patch', hunks: [{ newStart: 3, lines: [' x'] }] }] },
        { path: '/b', edits: [{ kind: 'nonsense' }] },
        { path: '', edits: [{ kind: 'remove' }] },
        { path: '/c', edits: [] },
      ]),
    ).toEqual([{ path: '/a', edits: [{ kind: 'patch', hunks: [{ newStart: 3, oldStart: 3, lines: [' x'] }] }] }])
    expect(requestsOf('x')).toEqual([])
  })
})
