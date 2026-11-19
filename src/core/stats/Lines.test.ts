import { describe, expect, it } from 'vitest'
import { MINUTES_PER_DAY, MinuteSet, editLines, isTestPath, writtenLines } from './Lines'

describe('MinuteSet', () => {
  it('counts a minute marked twice once, and ignores minutes outside the day', () => {
    const set = MinuteSet.empty()
    expect(set.isEmpty()).toBe(true)
    set.mark(10)
    set.mark(10)
    set.mark(MINUTES_PER_DAY - 1)
    set.mark(-1)
    set.mark(MINUTES_PER_DAY)
    expect(set.count()).toBe(2)
  })

  it('survives the file, in the original encoding', () => {
    const set = MinuteSet.empty()
    set.mark(0)
    set.mark(9)
    // java.util.BitSet: bit 0 in byte 0, bit 9 in byte 1, trailing zero bytes left out.
    expect(set.encode()).toBe(Buffer.from([1, 2]).toString('base64'))
    expect(MinuteSet.decode(set.encode()).count()).toBe(2)
    expect(MinuteSet.empty().encode()).toBe('')
    expect(MinuteSet.decode('').isEmpty()).toBe(true)
  })

  it('joins two sets without counting a shared minute twice', () => {
    const a = MinuteSet.empty()
    const b = MinuteSet.empty()
    a.mark(1)
    a.mark(2)
    b.mark(2)
    b.mark(3)
    expect(a.union(b).count()).toBe(3)
  })
})

describe('editLines', () => {
  it('leaves the matching head and tail out of the change', () => {
    expect(editLines('a\nb\nc\nd', 'a\nB\nB2\nd')).toEqual({ added: 2, removed: 2, singleLine: false })
  })

  it("calls one line for one line the surgeon's cut", () => {
    expect(editLines('a\nb\nc', 'a\nx\nc')).toEqual({ added: 1, removed: 1, singleLine: true })
  })

  it('counts nothing for identical texts', () => {
    expect(editLines('same\ntext', 'same\ntext')).toEqual({ added: 0, removed: 0, singleLine: false })
  })

  it('counts a file written whole without a trailing empty line', () => {
    expect(writtenLines('a\nb\nc\n')).toBe(3)
    expect(writtenLines('one')).toBe(1)
    expect(writtenLines('')).toBe(0)
    expect(writtenLines('\n\n')).toBe(0)
  })
})

describe('isTestPath', () => {
  it('knows a test by its name or its folder', () => {
    for (const test of ['src/a.test.ts', 'pkg/foo_test.go', 'test_foo.py', 'App.spec.js', 'tests/helper.py', 'C:\\x\\__tests__\\a.js', 'e2e/run.ts']) {
      expect(isTestPath(test), test).toBe(true)
    }
    for (const plain of ['src/latest.ts', 'src/contest/a.ts', 'README.md', 'test']) {
      expect(isTestPath(plain), plain).toBe(plain === 'test')
    }
  })
})
