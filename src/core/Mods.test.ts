import { describe, expect, it } from 'vitest'
import {
  AddedCommands,
  MOD_QUESTION,
  ModStates,
  changedCommands,
  clearedState,
  isModQuestion,
  isNothing,
  modKindOf,
  modQuestionEvent,
  modSlotOf,
  type DescribedCommand,
} from './Mods'

const parse = (line: string): Record<string, unknown> => JSON.parse(line) as Record<string, unknown>

describe('what a mod says', () => {
  it('drops the redraw request and whatever else is for a surface', () => {
    expect(modKindOf(parse('{"type":"system","subtype":"ui_invalidate","event":"ui.render","uuid":"u","session_id":"s"}'))).toBe('drop')
    expect(modKindOf(parse('{"type":"system","subtype":"ui_focus","id":"pane"}'))).toBe('drop')
  })

  it('keeps a status line and the open panes as states, each in its slot', () => {
    const status = parse('{"type":"system","subtype":"ui_status","plugin":"probe","text":"3 passing"}')
    const panes = parse('{"type":"system","subtype":"ui_panes","panes":[{"id":"blast-radius","title":"Blast Radius","plugin":"blast-radius","rows":12}]}')
    expect([modKindOf(status), modKindOf(panes)]).toEqual(['state', 'state'])
    expect([modSlotOf(status), modSlotOf(panes)]).toEqual(['status:probe', 'ui_panes'])
  })

  it('sends a toast live and a log line as the conversation’s', () => {
    expect(modKindOf(parse('{"type":"system","subtype":"ui_toast","plugin":"probe","text":"done","timeout_ms":4000}'))).toBe('live')
    expect(modKindOf(parse('{"type":"system","subtype":"ui_log","plugin":"probe","text":"build finished"}'))).toBe('feed')
  })

  it('reads a cleared status and an empty list of panes as nothing left', () => {
    expect(isNothing(parse('{"type":"system","subtype":"ui_status","plugin":"probe","text":null}'))).toBe(true)
    expect(isNothing(parse('{"type":"system","subtype":"ui_status","plugin":"probe"}'))).toBe(true)
    expect(isNothing(parse('{"type":"system","subtype":"ui_panes","panes":[]}'))).toBe(true)
    expect(isNothing(parse('{"type":"system","subtype":"ui_status","plugin":"probe","text":"x"}'))).toBe(false)
  })

  it("says a cleared slot in the CLI's own words", () => {
    const status = clearedState('status:probe')!
    const panes = clearedState('ui_panes')!
    expect([modKindOf(status), modSlotOf(status), isNothing(status)]).toEqual(['state', 'status:probe', true])
    expect([modKindOf(panes), isNothing(panes)]).toEqual(['state', true])
  })

  it('takes no event of an ordinary conversation for a mod’s', () => {
    const ordinary = [
      '{"type":"system","subtype":"hook_started","hook_id":"h","hook_name":"SessionStart:startup"}',
      '{"type":"system","subtype":"init","cwd":"/w","session_id":"s","slash_commands":["compact"],"plugins":[]}',
      '{"type":"system","subtype":"status","status":"requesting"}',
      '{"type":"system","subtype":"commands_changed","commands":[{"name":"compact","builtin":true}]}',
      '{"type":"system","subtype":"task_progress","task_id":"wf-1"}',
      '{"type":"stream_event","event":{"type":"message_start"}}',
      '{"type":"assistant","message":{"content":[{"type":"text","text":"it sends \\"subtype\\":\\"ui_toast\\" lines"}]}}',
      '{"type":"result","subtype":"ui_status","result":"x"}',
    ]
    for (const line of ordinary) expect(modKindOf(parse(line)), line).toBeUndefined()
  })

  it("tells a mod's question by its identifier, and draws its card as an event", () => {
    expect(isModQuestion('toolu_plugin_db08f9b6417f4de8a6f8d1c033266501')).toBe(true)
    expect(isModQuestion('toolu_01ABCDEFGHIJKLMNOPQRSTUV')).toBe(false)
    expect(isModQuestion('toolu_vrtx_01ABCDEFGHIJ')).toBe(false)
    expect(isModQuestion('toolu_bdrk_01ABCDEFGHIJ')).toBe(false)
    const input = { questions: [{ question: 'Pick one', header: 'Plugin', options: [{ label: 'Red', description: '' }], multiSelect: false }] }
    const event = modQuestionEvent('toolu_plugin_1', input)
    expect(event).toEqual({ type: 'system', subtype: MOD_QUESTION, tool_use_id: 'toolu_plugin_1', input })
    expect(modKindOf(event)).toBeUndefined()
  })
})

describe('ModStates', () => {
  const status = (plugin: string, text: string | null) => ({ type: 'system', subtype: 'ui_status', plugin, text })
  const panes = { type: 'system', subtype: 'ui_panes', panes: [{ id: 'p', title: 'P', plugin: 'm' }] }

  it('keeps the latest event of a slot, slots in the order first filled, conversations apart', () => {
    const states = new ModStates()
    states.keep('main', 'status:a', status('a', '1'))
    states.keep('main', 'ui_panes', panes)
    states.keep('other', 'status:b', status('b', '2'))
    states.keep('main', 'status:a', status('a', '3'))
    expect(states.of('main')).toEqual([status('a', '3'), panes])
    expect(states.of('other')).toEqual([status('b', '2')])
  })

  it('forgets a state gone back to nothing', () => {
    const states = new ModStates()
    states.keep('main', 'status:a', status('a', '1'))
    states.keep('main', 'ui_panes', panes)
    states.keep('main', 'status:a', status('a', null))
    states.keep('main', 'ui_panes', { type: 'system', subtype: 'ui_panes', panes: [] })
    expect(states.of('main')).toEqual([])
  })

  it('lets everything go and says which slots there were', () => {
    const states = new ModStates()
    states.keep('main', 'status:a', status('a', '1'))
    states.keep('main', 'ui_panes', panes)
    expect(states.clear('main')).toEqual(['status:a', 'ui_panes'])
    expect(states.of('main')).toEqual([])
    expect(states.clear('main')).toEqual([])
  })
})

describe('AddedCommands', () => {
  const described = (name: string, fromMod = true): DescribedCommand => ({ name, description: `${name} does it`, argumentHint: '', builtin: false, fromMod })

  it('reads the later catalogue, telling a mod’s command from a skill and an MCP prompt', () => {
    const event = parse(
      '{"type":"system","subtype":"commands_changed","commands":[' +
        '{"name":"compact","description":"Clear the history","argumentHint":"<instructions>","aliases":[],"builtin":true},' +
        '{"name":"pdf","description":"PDF files (claude.ai sync)","argumentHint":"","aliases":[]},' +
        '{"name":"snakein:analyze (MCP)","description":"Analyze the calls","argumentHint":""},' +
        '{"name":"mcp__server__prompt","description":"A prompt","argumentHint":""},' +
        '{"name":"replay","description":"Replay Theater","argumentHint":""}]}',
    )
    expect(changedCommands(event)?.map((command) => [command.name, command.builtin, command.fromMod])).toEqual([
      ['compact', true, false],
      ['pdf', false, false],
      ['snakein:analyze (MCP)', false, false],
      ['mcp__server__prompt', false, false],
      ['replay', false, true],
    ])
  })

  it('takes no other event for the later catalogue', () => {
    expect(changedCommands(parse('{"type":"system","subtype":"init","slash_commands":["compact"]}'))).toBeUndefined()
    expect(changedCommands(parse('{"type":"system","subtype":"commands_changed","task_id":"t","commands":[]}'))).toBeUndefined()
  })

  it('adds a mod’s command the first catalogue lacked, with its description', () => {
    const added = new AddedCommands()
    added.noteCatalogue('main', ['compact', 'review'])
    expect(added.noteChanged('main', [described('compact', false), described('review'), described('replay')])).toBe(true)
    expect(added.all()).toEqual({ replay: { description: 'replay does it', argumentHint: '' } })
    // The same again changes nothing.
    expect(added.noteChanged('main', [described('replay')])).toBe(false)
  })

  it('adds nothing without a mod, or before the first catalogue', () => {
    const added = new AddedCommands()
    expect(added.noteChanged('main', [described('replay')])).toBe(false)
    added.noteCatalogue('main', ['compact', 'review'])
    expect(added.noteChanged('main', [described('compact', false), described('review'), described('pdf', false)])).toBe(false)
    expect(added.all()).toEqual({})
  })

  it('forgets what a process learned when it is replaced or its tab closed', () => {
    const added = new AddedCommands()
    added.noteCatalogue('main', ['compact'])
    added.noteChanged('main', [described('replay')])
    expect(added.forget('main')).toBe(true)
    expect(added.all()).toEqual({})
    expect(added.forget('main')).toBe(false)
  })

  it('merges conversations, the first to name a command winning', () => {
    const added = new AddedCommands()
    added.noteCatalogue('a', [])
    added.noteCatalogue('b', [])
    added.noteChanged('a', [{ ...described('replay'), description: 'from a' }])
    added.noteChanged('b', [{ ...described('replay'), description: 'from b' }, described('clock')])
    expect(added.all()).toEqual({ replay: { description: 'from a', argumentHint: '' }, clock: { description: 'clock does it', argumentHint: '' } })
  })
})
