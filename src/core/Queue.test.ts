import { describe, expect, it } from 'vitest'
import { SessionQueue, rowTokens } from './Queue'

const entry = (id: string, extra = {}) => ({ id, text: `text ${id}`, images: [], ...extra })

describe('SessionQueue', () => {
  it('adds at the end, or back before the message that followed it', () => {
    const queue = new SessionQueue()
    queue.add('t', entry('a'))
    queue.add('t', entry('b'))
    queue.add('t', entry('c'), 'b')
    queue.add('t', entry('d'), 'gone')
    expect(queue.of('t').map((e) => e.id)).toEqual(['a', 'c', 'b', 'd'])
  })

  it('keeps one copy of a message sent twice', () => {
    const queue = new SessionQueue()
    queue.add('t', entry('a'))
    queue.add('t', entry('a', { text: 'again' }))
    expect(queue.of('t')).toHaveLength(1)
  })

  it('takes a message out for editing with its place, and not one that already fired', () => {
    const queue = new SessionQueue()
    queue.add('t', entry('a'))
    queue.add('t', entry('b'))
    expect(queue.takeOut('t', 'a')).toEqual({ entry: entry('a'), before: 'b' })
    expect(queue.takeOut('t', 'b')).toEqual({ entry: entry('b'), before: undefined })
    expect(queue.takeOut('t', 'a')).toBeUndefined()
  })

  it('reorders by name, leaving what the order did not mention at the end', () => {
    const queue = new SessionQueue()
    for (const id of ['a', 'b', 'c']) queue.add('t', entry(id))
    expect(queue.reorder('t', ['c', 'a', 'nope']).map((e) => e.id)).toEqual(['c', 'a', 'b'])
  })

  it('fires from the front, drops one, and clears a tab', () => {
    const queue = new SessionQueue()
    for (const id of ['a', 'b', 'c']) queue.add('t', entry(id))
    expect(queue.take('t')?.id).toBe('a')
    expect(queue.remove('t', 'c').map((e) => e.id)).toEqual(['b'])
    expect(queue.clear('t')).toBe(true)
    expect(queue.clear('t')).toBe(false)
    expect(queue.take('t')).toBeUndefined()
  })

  it('tells the page the list without image bytes', () => {
    const queue = new SessionQueue()
    queue.add('t', entry('a', { images: [{ mediaType: 'image/png', data: 'AAAA' }], quotes: ['q'.repeat(300)], tokens: [{ value: 'hi' }] }))
    expect(queue.message('t')).toEqual({
      type: 'queue',
      sessionId: 't',
      items: [{ id: 'a', text: 'text a', images: 1, tokens: [{ value: 'hi' }], quotes: ['q'.repeat(200)] }],
    })
  })
})

describe('rowTokens', () => {
  it('drops a chip\'s bytes, cuts its text and the words past what a row shows', () => {
    const tokens = rowTokens([
      { value: 'a'.repeat(390) },
      { chip: { kind: 'image', data: 'BYTES', text: 't'.repeat(250) } },
      { value: ' and a long tail ' + 'x'.repeat(50) },
      { value: '  more words ' },
      'odd',
    ]) as Record<string, unknown>[]
    expect(tokens[0]).toEqual({ value: 'a'.repeat(390) })
    expect(tokens[1]).toEqual({ chip: { kind: 'image', text: 't'.repeat(200) } })
    expect(tokens[2].value).toBe(' and a lon…')
    expect(tokens[3].value).toBe(' mo… ')
    expect(tokens[4]).toBe('odd')
    expect(rowTokens('not a list')).toBeUndefined()
  })
})
