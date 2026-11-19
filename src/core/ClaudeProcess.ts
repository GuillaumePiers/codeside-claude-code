import { type ChildProcessWithoutNullStreams, spawn } from 'node:child_process'

/**
 * One running `claude` CLI process for one conversation (one tab).
 *
 * The CLI is started in streaming mode: we write user messages to its stdin as JSON lines and it
 * writes its events (system init, assistant messages, tool calls, results...) to stdout, one JSON
 * object per line. This is the same launch the original JetBrains shell used (see ClaudeLaunch.kt).
 */
export interface ClaudeProcessOptions {
  executable: string
  cwd: string
  model?: string
  effort?: string
  /** The panel's mode name; 'manual' is the CLI's 'default'. */
  mode?: string
  /** A conversation to continue, by the CLI's own conversation id. */
  resume?: string
  onEvent: (event: Record<string, unknown>) => void
  onStderr: (text: string) => void
  onExit: (code: number) => void
}

export const cliMode = (mode: string): string => (mode === 'manual' ? 'default' : mode)

export class ClaudeProcess {
  private readonly child: ChildProcessWithoutNullStreams
  private pending = ''
  /** Our own control requests waiting for the CLI's answer, by request id. */
  private readonly awaiting = new Map<string, (response: Record<string, unknown> | undefined) => void>()
  private nextRequest = 0

  constructor(options: ClaudeProcessOptions) {
    const args = [
      '--print',
      '--verbose',
      '--output-format', 'stream-json',
      '--input-format', 'stream-json',
      '--include-partial-messages',
      // Permission questions come to us over the same stream, as control_request lines (see Permissions.ts).
      '--permission-prompt-tool', 'stdio',
    ]
    if (options.model) args.push('--model', options.model)
    // 'auto' leaves the choice to the CLI; 'ultracode' starts on xhigh and is switched on live (effortSettings).
    if (options.effort && options.effort !== 'auto') args.push('--effort', options.effort === 'ultracode' ? 'xhigh' : options.effort)
    if (options.mode) args.push('--permission-mode', cliMode(options.mode))
    if (options.resume) args.push('--resume', options.resume)

    this.child = spawn(options.executable, args, {
      cwd: options.cwd,
      env: process.env,
      // On Windows `claude` is a .cmd shim, which only a shell can start.
      shell: process.platform === 'win32',
    })

    this.child.stdout.setEncoding('utf8')
    this.child.stdout.on('data', (chunk: string) => {
      // A JSON line can arrive split over several chunks: keep the unfinished tail for the next one.
      this.pending += chunk
      const lines = this.pending.split('\n')
      this.pending = lines.pop() ?? ''
      for (const line of lines) {
        if (!line.trim()) continue
        try {
          options.onEvent(JSON.parse(line) as Record<string, unknown>)
        } catch {
          options.onStderr(`unparsable line from claude: ${line.slice(0, 200)}`)
        }
      }
    })

    this.child.stderr.setEncoding('utf8')
    this.child.stderr.on('data', (chunk: string) => options.onStderr(chunk))

    this.child.on('error', (error) => {
      options.onStderr(`claude could not start: ${error.message}`)
      options.onExit(-1)
    })
    this.child.on('exit', (code) => options.onExit(code ?? -1))
  }

  /** Writes one message to the CLI, in the format the SDK uses. */
  send(message: Record<string, unknown>): boolean {
    if (this.child.stdin.destroyed) return false
    this.child.stdin.write(JSON.stringify(message) + '\n')
    return true
  }

  /**
   * `context` is the note about the editor (see EditorContext.ts): a block of its own after the text and
   * images, so the person's words stay their words in the transcript, its title and its search.
   */
  sendPrompt(text: string, images: { mediaType: string; data: string }[] = [], uuid?: string, context?: string): boolean {
    const content: Record<string, unknown>[] = [{ type: 'text', text }]
    for (const image of images) {
      content.push({ type: 'image', source: { type: 'base64', media_type: image.mediaType, data: image.data } })
    }
    if (context) content.push({ type: 'text', text: context })
    return this.send({ type: 'user', ...(uuid ? { uuid } : {}), message: { role: 'user', content } })
  }

  /**
   * Asks the CLI something over the control channel (get_usage, for one). Resolves with its answer, or
   * undefined on an error or after `timeoutMs`: a forgotten answer must not hang anything.
   */
  control(subtype: string, request: Record<string, unknown> = {}, timeoutMs = 15_000): Promise<Record<string, unknown> | undefined> {
    const requestId = `cc-${subtype}-${++this.nextRequest}`
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.awaiting.delete(requestId)
        resolve(undefined)
      }, timeoutMs)
      this.awaiting.set(requestId, (response) => {
        clearTimeout(timer)
        resolve(response)
      })
      if (!this.send({ type: 'control_request', request_id: requestId, request: { subtype, ...request } })) {
        this.awaiting.delete(requestId)
        clearTimeout(timer)
        resolve(undefined)
      }
    })
  }

  /** The CLI answered one of our control requests; returns whether it was ours. */
  handleControlResponse(event: Record<string, unknown>): boolean {
    const response = event.response as Record<string, unknown> | undefined
    const requestId = typeof response?.request_id === 'string' ? response.request_id : ''
    const waiter = this.awaiting.get(requestId)
    if (!waiter) return false
    this.awaiting.delete(requestId)
    waiter(response?.subtype === 'success' ? ((response.response as Record<string, unknown>) ?? {}) : undefined)
    return true
  }

  /** Answers one control_request from the CLI (a permission question). */
  respond(requestId: string, response: Record<string, unknown>): boolean {
    return this.send({ type: 'control_response', response: { subtype: 'success', request_id: requestId, response } })
  }

  /** The settings that carry an effort level, the way the original applied them (effortSettings). */
  static effortSettings(effort: string): Record<string, unknown> {
    if (effort === 'ultracode') return { effortLevel: 'xhigh', ultracode: true }
    if (effort === 'auto') return { effortLevel: null, ultracode: false }
    return { effortLevel: effort, ultracode: false }
  }

  /** Changes the permission mode of the running process without restarting it. */
  setMode(mode: string): void {
    this.send({
      type: 'control_request',
      request_id: `mode-${Date.now()}`,
      request: { subtype: 'set_permission_mode', mode: cliMode(mode) },
    })
  }

  /** Stops the current turn, as Escape does in the terminal. */
  interrupt(): void {
    this.send({ type: 'control_request', request_id: `interrupt-${Date.now()}`, request: { subtype: 'interrupt' } })
  }

  kill(): void {
    this.child.kill()
  }
}
