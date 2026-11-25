import { describe, expect, it } from 'vitest'
import { allow, command, deny, parsePermission, rememberRules, target } from './Permissions'

const request = (extra: Record<string, unknown> = {}): Record<string, unknown> => ({
  type: 'control_request',
  request_id: 'req-1',
  request: { subtype: 'can_use_tool', tool_name: 'Bash', input: { command: 'ls' }, ...extra },
})

describe('parsePermission', () => {
  it('ignores anything that is not a can_use_tool request', () => {
    expect(parsePermission({ type: 'assistant' })).toBeUndefined()
    expect(parsePermission({ type: 'control_request', request_id: 'x' })).toBeUndefined()
    expect(parsePermission({ type: 'control_request', request: { subtype: 'interrupt' } })).toBeUndefined()
  })

  it('reads a request with its defaults', () => {
    expect(parsePermission(request())).toEqual({
      requestId: 'req-1',
      toolName: 'Bash',
      toolUseId: undefined,
      input: { command: 'ls' },
      suggestions: [],
      reason: '',
      agentId: undefined,
      suppressAlwaysAllow: false,
    })
  })

  it('keeps the optional fields and strips terminal colours from the reason', () => {
    const parsed = parsePermission(
      request({
        tool_use_id: 'tool-9',
        agent_id: 'agent-2',
        permission_suggestions: [{ type: 'addRules' }],
        decision_reason: '  \u001b[1;31mdangerous\u001b[0m command ',
        suppress_always_allow_rule: true,
      }),
    )
    expect(parsed).toMatchObject({
      toolUseId: 'tool-9',
      agentId: 'agent-2',
      suggestions: [{ type: 'addRules' }],
      reason: 'dangerous command',
      suppressAlwaysAllow: true,
    })
  })

  it('reads a missing input as an empty one', () => {
    expect(parsePermission(request({ input: undefined }))?.input).toEqual({})
  })
})

describe('target', () => {
  it('names the file being edited, without its folders', () => {
    expect(target('Edit', { file_path: '/a/b/c.ts' })).toBe('wants to edit c.ts')
    expect(target('NotebookEdit', { notebook_path: 'C:\\x\\n.ipynb' })).toBe('wants to edit n.ipynb')
  })

  it('describes commands, network and other tools', () => {
    expect(target('Bash', {})).toBe('wants to run a command')
    expect(target('WebFetch', {})).toBe('wants to reach the network')
    expect(target('WebSearch', {})).toBe('wants to reach the network')
    expect(target('mcp__x__y', {})).toBe('wants to use mcp__x__y')
  })
})

describe('command', () => {
  it('shows the command, then the address, then the file, then the tool', () => {
    expect(command('Bash', { command: 'ls', url: 'u' })).toBe('ls')
    expect(command('WebFetch', { url: 'https://example.com' })).toBe('https://example.com')
    expect(command('Write', { file_path: '/f' })).toBe('/f')
    expect(command('Task', {})).toBe('Task')
  })
})

describe('allow and deny', () => {
  it('allows with the input unchanged and rules only when there are some', () => {
    expect(allow({ a: 1 })).toEqual({ behavior: 'allow', updatedInput: { a: 1 } })
    expect(allow({ a: 1 }, [{ r: 1 }])).toEqual({ behavior: 'allow', updatedInput: { a: 1 }, updatedPermissions: [{ r: 1 }] })
  })

  it('denies with a message, a default one when empty', () => {
    expect(deny('no')).toEqual({ behavior: 'deny', message: 'no' })
    expect(deny('')).toEqual({ behavior: 'deny', message: 'The user declined.' })
  })
})

describe('rememberRules', () => {
  const offered = [
    { type: 'setMode', mode: 'acceptEdits', destination: 'session' },
    { type: 'addDirectories', directories: ['/elsewhere'], destination: 'session' },
    { type: 'addRules', rules: [{ toolName: 'Bash', ruleContent: 'ls:*' }], behavior: 'allow', destination: 'localSettings' },
  ]

  it("keeps every change the CLI offered, as it offered them, and nothing that is not one", () => {
    expect(rememberRules(parsePermission(request({ permission_suggestions: [...offered, null, 'x', {}] }))!)).toEqual(offered)
  })

  it('keeps nothing when the CLI offered nothing or forbids remembering - never the whole tool', () => {
    expect(rememberRules(parsePermission(request())!)).toEqual([])
    expect(rememberRules(parsePermission(request({ permission_suggestions: offered, suppress_always_allow_rule: true }))!)).toEqual([])
  })
})
