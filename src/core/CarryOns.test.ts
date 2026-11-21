import { describe, expect, it } from 'vitest'
import {
  CarryOns,
  LIMIT_WAIT_MS,
  MIN_WAIT_MS,
  RESET_SLACK_MS,
  UNKNOWN_RESET_MS,
  carryOnLanguage,
  carryOnWords,
  forAgent,
  helpersAtWork,
  isLimitRefusal,
  limitAcross,
  limitWait,
  merged,
  rateLimitOf,
} from './CarryOns'

const now = 1_800_000_000_000

describe('what is owed', () => {
  it('lets an account switch cover everything, and a restart add to what is there', () => {
    expect(merged({ reason: 'limit', notBefore: 5 }, { reason: 'accountSwitch' })).toEqual({ reason: 'accountSwitch' })
    expect(merged({ reason: 'accountSwitch' }, { reason: 'limit', notBefore: 5 })).toEqual({ reason: 'accountSwitch' })
    expect(merged({ reason: 'limit', notBefore: 5 }, { reason: 'restart' })).toEqual({ reason: 'limit', notBefore: 5, helpersLost: true })
    expect(merged({ reason: 'limit', helpersLost: true, silent: true }, { reason: 'limit', notBefore: 9 })).toEqual({ reason: 'limit', notBefore: 9, helpersLost: true, silent: true })
  })

  it('waits a limit out to its reset plus slack, or tries after a while when it did not say', () => {
    expect(limitWait(now, now + 3_600_000, undefined)).toEqual({ reason: 'limit', notBefore: now + 3_600_000 + RESET_SLACK_MS, tries: 0 })
    expect(limitWait(now, undefined, undefined)).toEqual({ reason: 'limit', notBefore: now + UNKNOWN_RESET_MS + RESET_SLACK_MS, guess: true, tries: 0 })
    expect(limitWait(now, now + 1_000, undefined)?.notBefore).toBe(now + MIN_WAIT_MS + RESET_SLACK_MS)
  })

  it('does not wait more than six hours, nor a fourth time in a row', () => {
    expect(limitWait(now, now + LIMIT_WAIT_MS + 1, undefined)).toBeUndefined()
    expect(limitWait(now, undefined, { reason: 'limit', tries: 1 })?.tries).toBe(2)
    expect(limitWait(now, undefined, { reason: 'limit', tries: 2 })).toBeUndefined()
  })

  it('goes on at once when the tab moves to another account', () => {
    expect(limitAcross({ reason: 'limit', notBefore: now, guess: true, tries: 1 })).toEqual({ reason: 'limit', moved: true, guess: false, notBefore: undefined, tries: 1 })
  })

  it('waits only for background agents heard from lately', () => {
    expect(helpersAtWork(1, now - 60_000, now)).toBe(true)
    expect(helpersAtWork(1, now - 31 * 60_000, now)).toBe(false)
    expect(helpersAtWork(0, now, now)).toBe(false)
  })

  it('keeps the book: due, cancelled, said and answered', () => {
    const changed: string[] = []
    const book = new CarryOns((id) => changed.push(id))
    book.owe('t', { reason: 'limit', notBefore: now + 10 })
    expect(book.take('t', now)).toBeUndefined()
    expect(book.due(now + 10)).toEqual(['t'])
    // "Don't carry on" under a limit: silent, still waiting.
    book.cancel('t')
    expect(book.of('t')).toMatchObject({ silent: true })
    expect(book.take('t', now + 10)).toMatchObject({ silent: true })
    expect(book.lastSaid('t')).toBeUndefined()

    book.owe('t', { reason: 'limit' })
    book.take('t', now)
    expect(book.lastSaid('t')).toMatchObject({ reason: 'limit' })
    book.answered('t')
    expect(book.lastSaid('t')).toBeUndefined()

    book.owe('t', { reason: 'accountSwitch' })
    book.cancel('t')
    expect(book.of('t')).toBeUndefined()
    expect(changed.length).toBeGreaterThan(0)
  })
})

describe('the words', () => {
  it('speaks the panel’s language, inside the tag that names whose they are', () => {
    expect(carryOnLanguage('zh')).toBe('zh-Hans')
    expect(carryOnLanguage('pt')).toBe('pt-BR')
    expect(carryOnLanguage('fr-CA')).toBe('fr')
    expect(carryOnLanguage('it')).toBe('en')
    expect(carryOnWords({ reason: 'accountSwitch' }, 'fr')).toMatch(/^L'interruption ci-dessus/)
    expect(carryOnWords({ reason: 'limit' }, 'en')).toBe('The usage limit that stopped you has reset. Carry on from where you stopped.')
    expect(carryOnWords({ reason: 'limit', moved: true, helpersLost: true }, 'en')).toMatch(/moved to another account\. .*restart of Claude Code/)
    expect(carryOnWords({ reason: 'restart' }, 'ru')).toMatch(/^Claude Code перезапустили/)
    expect(forAgent('limit', 'go')).toBe('<panel-carry-on reason="limit">go</panel-carry-on>')
  })
})

describe('limits in the stream', () => {
  it('reads a refusal and its reset, and leaves extra usage and a past reset alone', () => {
    const at = (info: Record<string, unknown>) => rateLimitOf({ type: 'rate_limit_event', rate_limit_info: info }, now)
    expect(at({ status: 'rejected', resetsAt: now / 1000 + 60 })).toEqual({ stopped: true, resetsAt: now + 60_000 })
    expect(at({ status: 'rejected', isUsingOverage: true })).toEqual({ stopped: false })
    expect(at({ status: 'rejected', resetsAt: now / 1000 - 1 })?.stopped).toBe(false)
    expect(at({ status: 'allowed' })?.stopped).toBe(false)
    expect(rateLimitOf({ type: 'assistant' })).toBeUndefined()
  })

  it('tells the conversation’s own refusal from a subagent’s', () => {
    expect(isLimitRefusal({ type: 'assistant', error: 'rate_limit', parent_tool_use_id: null })).toBe(true)
    expect(isLimitRefusal({ type: 'assistant', error: 'rate_limit', parent_tool_use_id: 'toolu_1' })).toBe(false)
    expect(isLimitRefusal({ type: 'assistant', error: 'authentication_failed' })).toBe(false)
  })
})
