import { execFile } from 'node:child_process'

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
      execFile(executable, ['--help'], { timeout: HELP_TIMEOUT_MS, shell: process.platform === 'win32' }, (error, stdout) =>
        resolve(error ? '' : String(stdout)),
      )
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
