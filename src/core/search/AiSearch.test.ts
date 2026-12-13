import { describe, expect, it } from 'vitest'
import { aiBody, aiSearch, errorIn, parseHits, stepIn } from './AiSearch'

const envelope = (result: string, error = false, structured?: string): string =>
  [
    '{"type":"system","subtype":"init"}',
    '{"type":"assistant","message":{"content":[{"type":"tool_use","name":"Grep","input":{"pattern":"balance"}}]}}',
    `{"type":"result","is_error":${error},"result":${result}${structured ? `,"structured_output":${structured}` : ''}}`,
  ].join('\n')

describe('AiSearch', () => {
  it("reads the hits out of the model's text", () => {
    const text = JSON.stringify('Here you go:\n```json\n{"hits":[{"conversationId":"bbbb","uuid":"u-4","reason":"about the balance"}]}\n```')
    expect(parseHits(envelope(text))).toEqual([{ conversation: 'bbbb', uuid: 'u-4', reason: 'about the balance' }])
  })

  it('takes a structured answer over the text', () => {
    expect(parseHits(envelope('"prose"', false, '{"hits":[{"conversationId":"a","uuid":"u","reason":""}]}'))).toEqual([
      { conversation: 'a', uuid: 'u', reason: '' },
    ])
  })

  it('takes an empty list as an answer, and prose as none', () => {
    expect(parseHits(envelope(JSON.stringify('{"hits":[]}')))).toEqual([])
    expect(parseHits(envelope('"I could not find anything."'))).toBeUndefined()
    expect(parseHits(envelope('"{}"', true))).toBeUndefined()
    expect(parseHits('not json')).toBeUndefined()
  })

  it('drops a hit without names', () => {
    expect(parseHits(envelope(JSON.stringify('{"hits":[{"uuid":"u"},{"conversationId":"a","uuid":"u2"}]}')))).toEqual([
      { conversation: 'a', uuid: 'u2', reason: '' },
    ])
  })

  it("reads the model's steps out of the stream", () => {
    expect(stepIn('{"type":"assistant","message":{"content":[{"type":"tool_use","name":"Grep","input":{"pattern":"Deepgram|баланс"}}]}}')).toEqual({
      kind: 'grep',
      subject: 'Deepgram|баланс',
    })
    expect(stepIn('{"type":"assistant","message":{"content":[{"type":"tool_use","name":"Read","input":{"file_path":"/x/corpus/abc-123.txt"}}]}}')).toEqual({
      kind: 'read',
      subject: 'abc-123',
    })
    expect(stepIn('{"type":"assistant","message":{"content":[{"type":"tool_use","name":"Read","input":{"file_path":"/x/corpus/sessions.txt"}}]}}')).toEqual({
      kind: 'list',
      subject: '',
    })
    expect(stepIn('{"type":"assistant","message":{"content":[{"type":"text","text":"thinking"}]}}')).toBeUndefined()
    expect(stepIn('{"type":"result","result":"{}"}')).toBeUndefined()
    expect(stepIn('not json')).toBeUndefined()
  })

  it('puts the request last, between markers, with the date', () => {
    const body = aiBody('where did we talk about "balance"?', new Date(2026, 8, 1))
    expect(body).toContain('Today is 2026-09-01.')
    expect(body.endsWith('<<<REQUEST\nwhere did we talk about "balance"?\nREQUEST>>>\n')).toBe(true)
    expect(body.indexOf('REQUEST>>>')).toBeGreaterThan(body.indexOf('sessions.txt'))
  })

  it('reads the error out of the envelope', () => {
    expect(errorIn(envelope('"Not logged in"', true))).toBe('Not logged in')
    expect(errorIn(envelope('"fine"'))).toBeUndefined()
  })

  it('says an empty query as a code the panel words, without starting anything', async () => {
    const errors: string[] = []
    const fail = (): never => { throw new Error('nothing should start') }
    await aiSearch({ executable: 'claude', corpus: '', query: '  ', onStarted: fail, onStep: fail, onError: (e) => errors.push(e), onResult: fail })
    expect(errors).toEqual(['CODESIDE|searchEmpty'])
  })
})
