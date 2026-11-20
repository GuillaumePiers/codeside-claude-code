import { describe, expect, it } from 'vitest'
import { messageOf } from './TranscriptText'

const user = (text: string, uuid = 'u1', extra = ''): string =>
  `{"type":"user","uuid":"${uuid}","timestamp":"2026-08-14T09:12:00.000Z"${extra},"message":{"role":"user","content":${text}}}`
const assistant = (blocks: string, uuid = 'a1', model = 'claude-opus-5'): string =>
  `{"type":"assistant","uuid":"${uuid}","timestamp":"2026-08-14T09:13:00.000Z","message":{"model":"${model}","content":${blocks}}}`

describe('TranscriptText', () => {
  it("takes a person's bare message", () => {
    expect(messageOf('c1', user('"почему баланс не показывается?"'))).toEqual({
      conversation: 'c1',
      uuid: 'u1',
      at: Date.parse('2026-08-14T09:12:00.000Z'),
      speaker: 'you',
      text: 'почему баланс не показывается?',
    })
  })

  it('keeps the text blocks of an answer and drops the calls', () => {
    const line = assistant(
      '[{"type":"thinking","thinking":"hm"},{"type":"text","text":"Looked at the css."},{"type":"tool_use","id":"t","name":"Read","input":{}},{"type":"text","text":"Done."}]',
    )
    expect(messageOf('c1', line)).toMatchObject({ speaker: 'claude', text: 'Looked at the css.\nDone.' })
  })

  it('leaves out a tool result', () => {
    expect(messageOf('c1', user('[{"type":"tool_result","tool_use_id":"t","content":"file contents"}]'))).toBeUndefined()
  })

  it("leaves out the CLI's own marks", () => {
    expect(messageOf('c1', user('"a skill body"', 'u1', ',"isMeta":true'))).toBeUndefined()
    expect(messageOf('c1', user('"side"', 'u1', ',"isSidechain":true'))).toBeUndefined()
    expect(messageOf('c1', user('"This session is being continued"', 'u1', ',"isCompactSummary":true'))).toBeUndefined()
    expect(messageOf('c1', assistant('[{"type":"text","text":"Interrupted"}]', 'a1', '<synthetic>'))).toBeUndefined()
    expect(messageOf('c1', assistant('[{"type":"text","text":"(no content)"}]'))).toBeUndefined()
    expect(messageOf('c1', user('"<local-command-stdout>x</local-command-stdout>"'))).toBeUndefined()
    expect(messageOf('c1', user('"[Request interrupted by user]"'))).toBeUndefined()
    expect(messageOf('c1', user('"<panel-carry-on reason=\\"limit\\">Carry on from where you stopped.</panel-carry-on>"'))).toBeUndefined()
    expect(messageOf('c1', user('"<system-reminder>x</system-reminder>\\n<panel-carry-on reason=\\"limit\\">Carry on.</panel-carry-on>"'))).toBeUndefined()
    expect(messageOf('c1', '{"type":"ai-title","aiTitle":"Name","sessionId":"c1"}')).toBeUndefined()
    expect(messageOf('c1', 'not json')).toBeUndefined()
  })

  it('keeps a slash command as the command', () => {
    const line = user('"<command-message>deploy</command-message><command-name>/deploy</command-name><command-args>staging</command-args>"')
    expect(messageOf('c1', line)?.text).toBe('/deploy staging')
  })

  it('keeps the command line of a shell command and drops its output', () => {
    const text = '<bash-input>git status</bash-input>\\n<bash-stdout>On branch main\\nnothing to commit</bash-stdout>\\n<bash-exit-code>0</bash-exit-code>\\nNow fix the test'
    expect(messageOf('c1', user(`"${text}"`))?.text).toBe('! git status\n\nNow fix the test')
  })

  it('drops a reminder inside a message and keeps the words', () => {
    expect(messageOf('c1', user('"<system-reminder>be careful</system-reminder>look at this"'))?.text).toBe('look at this')
    expect(messageOf('c1', user('"<system-reminder>only this</system-reminder>"'))).toBeUndefined()
  })

  it('leaves out a line without a uuid: it cannot be jumped to', () => {
    expect(messageOf('c1', '{"type":"user","message":{"role":"user","content":"hello"}}')).toBeUndefined()
  })
})
