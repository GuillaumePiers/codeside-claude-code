import { type ChildProcessWithoutNullStreams, spawn } from 'node:child_process'
import { PROMPT_SUGGESTIONS_FLAG } from './CliHelp'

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
  /**
   * A fork: the conversation it branches off, started as a new one (`--fork-session`), and the line of
   * that conversation it ends on (`--resume-session-at`) - absent for all of it.
   */
  fork?: { from: string; at?: string }
  /** Which settings layers to load (`--setting-sources`); absent loads them all. */
  settingSources?: string
  /** Lets the conversation switch into "no questions" on the fly; only for a CLI that knows the flag. */
  allowBypass?: boolean
  /** Asks for a guess at the person's next message after each turn; only for a CLI that knows the flag. */
  promptSuggestions?: boolean
  /**
   * A one-off process for a single control request (the model catalogue before any conversation): no
   * hooks, MCP servers or skills to bring up, and nothing it could ask a person about.
   */
  ping?: boolean
  /** Added to the environment the CLI inherits. */
  env?: Record<string, string>
  /** Said to the model on top of its own system prompt (`--append-system-prompt`) - a scenario's briefing. */
  appendSystemPrompt?: string
  onEvent: (event: Record<string, unknown>) => void
  onStderr: (text: string) => void
  onExit: (code: number) => void
}

/** One answer to a control request of ours: the CLI's response, or why there is none. */
export interface ControlAnswer {
  response?: Record<string, unknown>
  error?: string
  /** Nothing came back in time. */
  timedOut?: boolean
  /** The process was gone, or went away before answering. */
  ended?: boolean
}

const NO_PROCESS = 'no live session'

export const cliMode = (mode: string): string => (mode === 'manual' ? 'default' : mode)

export class ClaudeProcess {
  private readonly child: ChildProcessWithoutNullStreams
  private pending = ''
  /** Our own control requests waiting for the CLI's answer, by request id. */
  private readonly awaiting = new Map<string, (answer: ControlAnswer) => void>()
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
    if (options.ping) args.push('--safe-mode', '--permission-mode', 'bypassPermissions')
    if (options.settingSources) args.push('--setting-sources', options.settingSources)
    if (options.appendSystemPrompt) args.push('--append-system-prompt', options.appendSystemPrompt)
    if (options.allowBypass) args.push('--allow-dangerously-skip-permissions')
    if (options.promptSuggestions) args.push(PROMPT_SUGGESTIONS_FLAG, 'true')
    if (options.model) args.push('--model', options.model)
    // 'auto' leaves the choice to the CLI; 'ultracode' starts on xhigh and is switched on live (effortSettings).
    if (options.effort && options.effort !== 'auto') args.push('--effort', options.effort === 'ultracode' ? 'xhigh' : options.effort)
    if (options.mode) args.push('--permission-mode', cliMode(options.mode))
    if (options.resume) args.push('--resume', options.resume)
    else if (options.fork) {
      args.push('--resume', options.fork.from, '--fork-session')
      if (options.fork.at) args.push('--resume-session-at', options.fork.at)
    }

    this.child = spawn(options.executable, args, {
      cwd: options.cwd,
      env: options.env ? { ...process.env, ...options.env } : process.env,
      // On Windows `claude` is a .cmd shim, which only a shell can start.
      shell: process.platform === 'win32',
    })

    const read = (line: string): void => {
      if (!line.trim()) return
      try {
        options.onEvent(JSON.parse(line) as Record<string, unknown>)
      } catch {
        options.onStderr(`unparsable line from claude: ${line.slice(0, 200)}`)
      }
    }
    this.child.stdout.setEncoding('utf8')
    this.child.stdout.on('data', (chunk: string) => {
      // A JSON line can arrive split over several chunks: keep the unfinished tail for the next one.
      this.pending += chunk
      const lines = this.pending.split('\n')
      this.pending = lines.pop() ?? ''
      for (const line of lines) read(line)
    })
    this.child.stdout.on('end', () => {
      const last = this.pending
      this.pending = ''
      read(last)
    })

    // A write racing the process's exit fails with EPIPE; left unhandled it would take the extension host down.
    this.child.stdin.on('error', (error) => options.onStderr(`could not write to claude: ${error.message}`))

    this.child.stderr.setEncoding('utf8')
    this.child.stderr.on('data', (chunk: string) => options.onStderr(chunk))

    let exited = false
    const exit = (code: number): void => {
      this.endAll()
      if (exited) return
      exited = true
      options.onExit(code)
    }
    this.child.on('error', (error) => {
      options.onStderr(`claude could not start: ${error.message}`)
      exit(-1)
    })
    this.child.on('exit', (code) => exit(code ?? -1))

    // No flag says ultracode: it is switched on over the control channel once the process is up.
    if (options.effort === 'ultracode') void this.control('apply_flag_settings', { settings: ClaudeProcess.effortSettings('ultracode') })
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
  async control(subtype: string, request: Record<string, unknown> = {}, timeoutMs = 15_000): Promise<Record<string, unknown> | undefined> {
    return (await this.request(subtype, request, timeoutMs)).response
  }

  /**
   * The same, with the CLI's error when it refused. `requestId` lets the caller cancel it later (see
   * [cancel]); the request is cancelled on the CLI's side too when the time runs out.
   */
  request(
    subtype: string,
    request: Record<string, unknown> = {},
    timeoutMs = 15_000,
    requestId = `cc-${subtype}-${++this.nextRequest}`,
  ): Promise<ControlAnswer> {
    return new Promise((resolve) => {
      const timer = setTimeout(() => {
        this.awaiting.delete(requestId)
        this.cancel(requestId)
        resolve({ error: `${subtype} timed out`, timedOut: true })
      }, timeoutMs)
      this.awaiting.set(requestId, (answer) => {
        clearTimeout(timer)
        resolve(answer)
      })
      if (!this.send({ type: 'control_request', request_id: requestId, request: { subtype, ...request } })) {
        this.awaiting.delete(requestId)
        clearTimeout(timer)
        resolve({ error: NO_PROCESS, ended: true })
      }
    })
  }

  /** Takes back one of our control requests still out; the CLI then answers it with an error. */
  cancel(requestId: string): void {
    this.send({ type: 'control_cancel_request', request_id: requestId })
  }

  /** The CLI answered one of our control requests; returns whether it was ours. */
  handleControlResponse(event: Record<string, unknown>): boolean {
    const response = event.response as Record<string, unknown> | undefined
    const requestId = typeof response?.request_id === 'string' ? response.request_id : ''
    const waiter = this.awaiting.get(requestId)
    if (!waiter) return false
    this.awaiting.delete(requestId)
    waiter(
      response?.subtype === 'success'
        ? { response: (response.response as Record<string, unknown>) ?? {} }
        : { error: typeof response?.error === 'string' ? response.error : 'refused' },
    )
    return true
  }

  /** Every request still out is told the process is gone. */
  private endAll(): void {
    for (const [id, waiter] of this.awaiting) {
      this.awaiting.delete(id)
      waiter({ error: NO_PROCESS, ended: true })
    }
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

  /**
   * Lets a one-off process leave by itself: for stream-json the end of the input is the end of the
   * conversation, and the CLI exits cleanly, its config written and its children stopped. Killed only if
   * it is still there after [graceMs] - a git clone it started would otherwise leave half a folder.
   */
  finish(graceMs = 5_000): void {
    this.child.stdin.end()
    const timer = setTimeout(() => this.child.kill(), graceMs)
    timer.unref()
    this.child.once('exit', () => clearTimeout(timer))
  }
}
