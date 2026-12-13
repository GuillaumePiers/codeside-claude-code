import * as fs from 'node:fs'
import * as path from 'node:path'

/**
 * How to start the CLI without a shell. On Windows `cmd.exe` cannot carry an argument over several lines
 * (every system prompt) nor an empty one (`--tools ''`), and reads `&`, `|` or `>` in a prompt as its own:
 * the executable is looked up the way `cmd.exe` would, and an npm or pnpm `.cmd` shim is replaced by what it
 * runs, so the arguments go through as they are.
 */
export interface Launch {
  file: string
  args: string[]
}

const envValue = (env: NodeJS.ProcessEnv, name: string): string =>
  env[name] ?? Object.entries(env).find(([key]) => key.toUpperCase() === name)?.[1] ?? ''

const isFile = (file: string): boolean => {
  try {
    return fs.statSync(file).isFile()
  } catch {
    return false
  }
}

/** The file `cmd.exe` would start for [name]: a path as given, otherwise each PATH folder with each PATHEXT. */
export const resolveOnPath = (name: string, env: NodeJS.ProcessEnv): string | undefined => {
  // A bare name never matches as is: npm puts a bash script `claude` beside `claude.cmd`.
  const extensions = (envValue(env, 'PATHEXT') || '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean).map((ext) => ext.toLowerCase())
  if (path.extname(name)) extensions.unshift('')
  const withExtension = (base: string): string | undefined => extensions.map((ext) => base + ext).find(isFile)
  if (/[\\/]/.test(name)) return withExtension(name)
  for (const folder of envValue(env, 'PATH').split(';').filter(Boolean)) {
    const found = withExtension(path.join(folder.replace(/^"|"$/g, ''), name))
    if (found) return found
  }
  return undefined
}

/** What an npm or pnpm shim runs: the first `"%dp0%\…"` / `"%~dp0\…"` script or program it names. */
export const shimTarget = (shim: string): string | undefined => {
  let text: string
  try {
    text = fs.readFileSync(shim, 'utf8')
  } catch {
    return undefined
  }
  for (const match of text.matchAll(/"%~?dp0%?\\([^"]+?\.(?:c?js|mjs|exe))"/gi)) {
    const relative = match[1].split('\\').join(path.sep)
    if (path.basename(relative).toLowerCase() === 'node.exe') continue
    return path.join(path.dirname(shim), relative)
  }
  return undefined
}

export const cliLaunch = (executable: string, args: string[], platform: NodeJS.Platform = process.platform, env: NodeJS.ProcessEnv = process.env): Launch => {
  if (platform !== 'win32') return { file: executable, args }
  const found = resolveOnPath(executable, env)
  if (!found || !/\.(cmd|bat)$/i.test(found)) return { file: found ?? executable, args }
  const target = shimTarget(found)
  // An unknown shim fails to start (EINVAL) rather than going back through cmd.exe.
  if (!target) return { file: found, args }
  if (/\.exe$/i.test(target)) return { file: target, args }
  const localNode = path.join(path.dirname(found), 'node.exe')
  const node = isFile(localNode) ? localNode : (resolveOnPath('node', env) ?? 'node')
  return { file: node, args: [target, ...args] }
}
