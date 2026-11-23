import { spawn } from 'node:child_process'
import * as path from 'node:path'

/**
 * A command typed into the input field through "!": run by the panel, not by the agent, in the
 * project's folder. Ported from ShellCommand.kt. The agent sees the output anyway: the page sends it
 * along with the next message.
 *
 * Through the person's own shell, interactive and with its profile, so PATH and aliases are those of
 * their terminal. No input: there is nowhere to type an answer, and a command reading stdin gets
 * end-of-file and finishes rather than waiting out the time limit.
 */
export interface ShellResult {
  exitCode: number
  stdout: string
  stderr: string
}

/** With room for a build and its tests, but not endless: the card has no Stop of its own. */
export const SHELL_TIMEOUT_MS = 120_000
/** A megabyte from `!find /` fits neither in a card nor in the agent's context. */
export const MAX_OUTPUT_CHARS = 40_000
/** The shell itself could not be started: negative, so no command's own code is mistaken for it. */
const NOT_STARTED = -1
/** Killed on time: what the `timeout` utility answers with. */
const TIMED_OUT = 124

const truncate = (text: string): string =>
  text.length <= MAX_OUTPUT_CHARS ? text : `${text.slice(0, MAX_OUTPUT_CHARS)}\n… output truncated`

/**
 * Written to both streams right before the command and right after it. An interactive shell with no
 * terminal complains about job control and its line editor while it starts, and a login shell says
 * "logout" as it leaves - in the person's language; what its profile prints is no output of the command
 * either. Only what stands between the two marks is kept.
 */
const START = '\u001eCODESIDE-START\u001e'
const END = '\u001eCODESIDE-END\u001e'

const marks = (mark: string): string => `printf '%s' '${mark}'; printf '%s' '${mark}' >&2`

/**
 * The person's shell, interactive and login. bash reads .bashrc (where aliases live) only when not a
 * login shell, so it is sourced, on a line of its own so the aliases expand. The command runs in a
 * subshell, so its own `exit` comes back here and the end mark is still written; fish has its own syntax.
 */
export const shellLine = (userShell: string, command: string): string[] => {
  if (process.platform === 'win32') return ['cmd.exe', '/c', command]
  const name = path.basename(userShell)
  if (name === 'fish') return [userShell, '-ilc', `${marks(START)}\nbegin\n${command}\nend\nset -l code $status\n${marks(END)}\nexit $code`]
  const bashrc = name === 'bash' ? '[ -f ~/.bashrc ] && source ~/.bashrc\n' : ''
  return [userShell, '-ilc', `${bashrc}${marks(START)}\n(\n${command}\n)\ncode=$?\n${marks(END)}\nexit $code`]
}

/** What stands between the marks; all of it when the shell never got as far as the first. */
const between = (text: string): string => {
  const start = text.indexOf(START)
  if (start < 0) return text
  const from = start + START.length
  const end = text.indexOf(END, from)
  return end < 0 ? text.slice(from) : text.slice(from, end)
}

export const runShell = (command: string, cwd: string, timeoutMs = SHELL_TIMEOUT_MS, userShell = process.env.SHELL || '/bin/sh'): Promise<ShellResult> =>
  new Promise((resolve) => {
    const [file, ...args] = shellLine(userShell, command)
    let stdout = ''
    let stderr = ''
    let timedOut = false
    let child: ReturnType<typeof spawn>
    try {
      // In a group of its own, so the time limit stops what the command started as well as the shell.
      child = spawn(file, args, { cwd, env: process.env, stdio: ['ignore', 'pipe', 'pipe'], detached: process.platform !== 'win32' })
    } catch (error) {
      resolve({ exitCode: NOT_STARTED, stdout: '', stderr: `Failed to run the command: ${String(error)}` })
      return
    }
    // Kept a little past the cut, so the cut itself still shows.
    const keep = (into: string, chunk: string): string => (into.length > MAX_OUTPUT_CHARS * 2 ? into : into + chunk)
    child.stdout?.setEncoding('utf8')
    child.stderr?.setEncoding('utf8')
    child.stdout?.on('data', (chunk: string) => (stdout = keep(stdout, chunk)))
    child.stderr?.on('data', (chunk: string) => (stderr = keep(stderr, chunk)))
    const timer = setTimeout(() => {
      timedOut = true
      try {
        if (process.platform !== 'win32' && child.pid) process.kill(-child.pid, 'SIGKILL')
        else child.kill('SIGKILL')
      } catch {
        child.kill('SIGKILL')
      }
    }, timeoutMs)
    child.on('error', (error) => {
      clearTimeout(timer)
      resolve({ exitCode: NOT_STARTED, stdout: '', stderr: `Failed to run the command: ${error.message}` })
    })
    child.on('close', (code) => {
      clearTimeout(timer)
      if (timedOut) {
        const said = truncate(between(stderr))
        const note = `Timed out after ${Math.round(timeoutMs / 1000)}s and was killed.`
        resolve({ exitCode: TIMED_OUT, stdout: truncate(between(stdout)), stderr: said.trim() ? `${said.trimEnd()}\n${note}` : note })
        return
      }
      resolve({ exitCode: code ?? NOT_STARTED, stdout: truncate(between(stdout)), stderr: truncate(between(stderr)) })
    })
  })
