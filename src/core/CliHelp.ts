import { execFile } from 'node:child_process'
import { cliLaunch } from './CliLaunch'

/**
 * Which launch flags the installed CLI knows, read once from `claude --help` per executable. A flag it
 * does not know is not waved through: the CLI refuses to start, and the conversation dies with nothing
 * on screen to say why.
 */
const HELP_TIMEOUT_MS = 10_000
const cache = new Map<string, Promise<string>>()

const helpOf = (executable: string): Promise<string> => {
  let help = cache.get(executable)
  if (!help) {
    help = new Promise((resolve) => {
      const launch = cliLaunch(executable, ['--help'])
      execFile(launch.file, launch.args, { timeout: HELP_TIMEOUT_MS }, (error, stdout) => resolve(error ? '' : String(stdout)))
    })
    // A failed read is asked again next time: the CLI may have been installed meanwhile.
    void help.then((text) => {
      if (!text) cache.delete(executable)
    })
    cache.set(executable, help)
  }
  return help
}

export const supportsFlag = async (executable: string, flag: string): Promise<boolean> =>
  new RegExp(`(^|[\\s,])${flag.replace(/[-]/g, '\\-')}([\\s,=]|$)`, 'm').test(await helpOf(executable))

export const ALLOW_BYPASS_FLAG = '--allow-dangerously-skip-permissions'

export const PROMPT_SUGGESTIONS_FLAG = '--prompt-suggestions'

export interface CliRun {
  ok: boolean
  stdout: string
  stderr: string
}

/**
 * One run of the CLI with `input` on stdin, for the things it answers by itself (`/config`, a rewrite of
 * a draft, `mcp add`). Never through a shell (see CliLaunch.ts): every argument goes as it is.
 */
export const runCli = (
  executable: string,
  args: string[],
  cwd: string,
  input = '',
  timeoutMs = 60_000,
  env?: Record<string, string>,
): Promise<CliRun> =>
  new Promise((resolve) => {
    const launch = cliLaunch(executable, args)
    const child = execFile(
      launch.file,
      launch.args,
      { cwd, timeout: timeoutMs, maxBuffer: 16 * 1024 * 1024, env: env ? { ...process.env, ...env } : process.env },
      (error, stdout, stderr) => resolve({ ok: !error, stdout: String(stdout), stderr: String(stderr) || (error ? error.message : '') }),
    )
    // A CLI that answers without reading what it was given closes the pipe first: nothing to report.
    child.stdin?.on('error', () => {})
    child.stdin?.end(input)
  })
