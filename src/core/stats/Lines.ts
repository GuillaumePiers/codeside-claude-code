/**
 * Two small measures the statistics are made of. Ported from Minutes.kt and EditLines.kt.
 */

export const MINUTES_PER_DAY = 24 * 60

/**
 * The minutes of one day something happened in: a bit per minute. A minute is active or it is not, so
 * marking it twice costs nothing and two sources (a turn running, a message sent) never count it twice.
 */
export class MinuteSet {
  private constructor(private readonly bits: Uint8Array) {}

  static empty(): MinuteSet {
    return new MinuteSet(new Uint8Array(MINUTES_PER_DAY / 8))
  }

  /** The same encoding as the original's file: java.util.BitSet's bytes, little-endian, in base64. */
  static decode(text: string): MinuteSet {
    const set = MinuteSet.empty()
    if (!text.trim()) return set
    // A file from a later version with more bits than a day holds is read up to the day's edge.
    set.bits.set(Buffer.from(text, 'base64').subarray(0, set.bits.length))
    return set
  }

  mark(minuteOfDay: number): void {
    if (minuteOfDay < 0 || minuteOfDay >= MINUTES_PER_DAY) return
    this.bits[minuteOfDay >> 3] |= 1 << (minuteOfDay & 7)
  }

  count(): number {
    let total = 0
    for (let byte of this.bits) {
      while (byte) {
        total += byte & 1
        byte >>= 1
      }
    }
    return total
  }

  isEmpty(): boolean {
    return this.bits.every((byte) => byte === 0)
  }

  encode(): string {
    let end = this.bits.length
    while (end > 0 && this.bits[end - 1] === 0) end--
    return end === 0 ? '' : Buffer.from(this.bits.subarray(0, end)).toString('base64')
  }

  /** Every minute either of the two was active in: a minute both marked is still one minute. */
  union(other: MinuteSet): MinuteSet {
    const joined = MinuteSet.empty()
    for (let i = 0; i < joined.bits.length; i++) joined.bits[i] = this.bits[i] | other.bits[i]
    return joined
  }
}

/**
 * How many lines an edit adds and takes away: the matching head and tail are cut off, the same rule
 * as the feed's "+12 −3" badge (hunksFor in webview/src/feed/tools.ts), so the two never disagree.
 */
export const editLines = (oldText: string, newText: string): { added: number; removed: number; singleLine: boolean } => {
  const before = oldText.split('\n')
  const after = newText.split('\n')
  let head = 0
  while (head < before.length && head < after.length && before[head] === after[head]) head++
  let tail = 0
  while (
    tail < before.length - head &&
    tail < after.length - head &&
    before[before.length - 1 - tail] === after[after.length - 1 - tail]
  ) {
    tail++
  }
  const added = after.length - head - tail
  const removed = before.length - head - tail
  return { added, removed, singleLine: added === 1 && removed === 1 }
}

/** A file written whole: every line is new. A trailing newline does not make an extra empty line. */
export const writtenLines = (content: string): number => {
  const trimmed = content.replace(/\n+$/, '')
  return trimmed === '' ? 0 : trimmed.split('\n').length
}

const TEST_NAME = /(^|[._-])(test|tests|spec|specs)([._-]|$)|_test\.|\.test\.|\.spec\.|test_/
const TEST_DIRECTORIES = new Set(['test', 'tests', '__tests__', 'spec', 'specs', 'e2e', 'testing'])

/** Whether a path names a test, by its own name or by a folder it sits in - several languages' conventions. */
export const isTestPath = (filePath: string): boolean => {
  const parts = filePath.replace(/\\/g, '/').toLowerCase().split('/')
  const name = parts[parts.length - 1] ?? ''
  if (TEST_NAME.test(name)) return true
  return parts.slice(0, -1).some((part) => TEST_DIRECTORIES.has(part))
}
