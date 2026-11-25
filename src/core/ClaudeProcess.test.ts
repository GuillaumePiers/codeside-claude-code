import * as fs from 'node:fs'
import * as path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { fakeClaude, tempDir, waitFor } from './__fixtures__/fakeClaude'
import { ClaudeProcess, cliMode } from './ClaudeProcess'

describe('ClaudeProcess', () => {
  let dir: string
  let argsFile: string
  let running: ClaudeProcess | undefined

  beforeEach(() => {
    dir = tempDir()
    argsFile = path.join(dir, 'args.jsonl')
    process.env.FAKE_CLAUDE_ARGS = argsFile
  })

  afterEach(() => {
    running?.kill()
    running = undefined
    delete process.env.FAKE_CLAUDE_ARGS
    fs.rmSync(dir, { recursive: true, force: true })
  })

  const start = (extra: Partial<ConstructorParameters<typeof ClaudeProcess>[0]> = {}) => {
    const events: Record<string, unknown>[] = []
    const stderr: string[] = []
    const exits: number[] = []
    running = new ClaudeProcess({
      executable: fakeClaude(),
      cwd: dir,
      onEvent: (event) => {
        events.push(event)
        if (event.type === 'control_response') running?.handleControlResponse(event)
      },
      onStderr: (text) => stderr.push(text),
      onExit: (code) => exits.push(code),
      ...extra,
    })
    return { process: running, events, stderr, exits }
  }

  /** The fake CLI creates the file before it writes the line: wait for the whole line. */
  const launched = (): Promise<true> =>
    waitFor(() => (fs.existsSync(argsFile) && fs.readFileSync(argsFile, 'utf8').includes('\n') ? true : undefined))

  const launchArgs = (): string[] => JSON.parse(fs.readFileSync(argsFile, 'utf8').trim().split('\n')[0]) as string[]

  it('starts the CLI in stream-json with the tab’s model, effort, mode and conversation', async () => {
    const { process } = start({ model: 'opus', effort: 'ultracode', mode: 'manual', resume: 'conv-1' })
    process.sendPrompt('hi')
    await launched()
    expect(launchArgs()).toEqual([
      '--print', '--verbose',
      '--output-format', 'stream-json',
      '--input-format', 'stream-json',
      '--include-partial-messages',
      '--permission-prompt-tool', 'stdio',
      '--model', 'opus',
      '--effort', 'xhigh',
      '--permission-mode', 'default',
      '--resume', 'conv-1',
    ])
    await waitFor(() => (fs.readFileSync(argsFile, 'utf8').includes('"ultracode":true') ? true : undefined))
    expect(fs.readFileSync(argsFile, 'utf8')).toContain('["control","apply_flag_settings",{"subtype":"apply_flag_settings","settings":{"effortLevel":"xhigh","ultracode":true}}]')
  })

  it('leaves the effort to the CLI on auto', async () => {
    start({ effort: 'auto' })
    await launched()
    expect(launchArgs()).not.toContain('--effort')
  })

  it('puts back together an event split over two chunks', async () => {
    const { process, events, stderr } = start()
    expect(process.sendPrompt('hello', [], 'uuid-1', '<system-reminder>note</system-reminder>')).toBe(true)
    await waitFor(() => events.find((e) => e.type === 'result'))
    const answer = events.find((e) => e.type === 'assistant') as { message: { content: { text: string }[] } }
    expect(answer.message.content[0].text).toBe('echo: hello\n<system-reminder>note</system-reminder>')
    expect(stderr).toEqual([])
  })

  it('resolves a control request with the CLI’s answer, or undefined on a refusal', async () => {
    const { process } = start()
    await expect(process.control('get_usage')).resolves.toMatchObject({ rate_limits: { five_hour: { utilization: 42.7 } } })
    await expect(process.control('set_model', { model: 'refused-model' })).resolves.toBeUndefined()
  })

  it('gives up on a control request nobody answers', async () => {
    const { process } = start()
    await expect(process.control('interrupt', {}, 100)).resolves.toBeUndefined()
  })

  it('reports a CLI that cannot start', async () => {
    const { exits, stderr } = start({ executable: path.join(dir, 'no-such-claude') })
    await waitFor(() => exits[0])
    expect(exits[0]).toBe(-1)
    expect(stderr.join('')).toContain('claude could not start')
  })

  it('answers the requests already out when the CLI cannot start', async () => {
    const { process, exits } = start({ executable: path.join(dir, 'no-such-claude') })
    const started = Date.now()
    await expect(process.control('get_usage', {}, 30_000)).resolves.toBeUndefined()
    expect(Date.now() - started).toBeLessThan(2_000)
    expect(exits).toEqual([-1])
  })

  it('reads a last line the CLI ends without a line break', async () => {
    const script = path.join(dir, 'no-newline.sh')
    fs.writeFileSync(script, `#!/bin/sh\nprintf '{"type":"result","subtype":"success"}'\n`, { mode: 0o755 })
    const { events } = start({ executable: script })
    await waitFor(() => events[0])
    expect(events).toEqual([{ type: 'result', subtype: 'success' }])
  })

  it('refuses to write once the process is gone', async () => {
    const { process, exits } = start()
    process.kill()
    await waitFor(() => (exits.length > 0 ? true : undefined))
    expect(process.send({ type: 'user' })).toBe(false)
    await expect(process.control('get_usage')).resolves.toBeUndefined()
  })

  it('maps the panel’s modes and efforts to the CLI’s', () => {
    expect(cliMode('manual')).toBe('default')
    expect(cliMode('plan')).toBe('plan')
    expect(ClaudeProcess.effortSettings('ultracode')).toEqual({ effortLevel: 'xhigh', ultracode: true })
    expect(ClaudeProcess.effortSettings('auto')).toEqual({ effortLevel: null, ultracode: false })
    expect(ClaudeProcess.effortSettings('low')).toEqual({ effortLevel: 'low', ultracode: false })
  })
})
