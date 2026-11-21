import type { ToolPermission } from '../Permissions'

/**
 * What the head of a run may do with its tools: read the project, ask git questions, run its tests and
 * linters - nothing that writes. Ported from HeadFence.kt; enforced by the answer to the CLI's permission
 * request, not by a line in a prompt.
 */
export interface FenceVerdict {
  ok: boolean
  why: string
}

const ALLOWED = new Set([
  'ls', 'cat', 'head', 'tail', 'wc', 'stat', 'file', 'du', 'df', 'pwd', 'which', 'whereis', 'type',
  'echo', 'printf', 'date', 'basename', 'dirname', 'realpath', 'readlink',
  'grep', 'egrep', 'fgrep', 'rg', 'ag', 'find', 'fd', 'sort', 'uniq', 'cut', 'tr', 'column', 'diff',
  'jq', 'yq', 'awk', 'sed',
  'git', 'gh', 'hg', 'svn',
  'node', 'npm', 'pnpm', 'yarn', 'npx', 'python', 'python3', 'pip', 'pip3', 'uv', 'poetry',
  'go', 'cargo', 'rustc', 'java', 'javac', 'gradle', './gradlew', 'gradlew', 'mvn', 'make',
  'dotnet', 'ruby', 'bundle', 'rake', 'php', 'composer', 'swift', 'kotlinc', 'tsc', 'eslint',
  'prettier', 'pytest', 'jest', 'vitest', 'ctest', 'docker', 'kubectl', 'curl', 'true',
])

const REFUSED_SUBCOMMANDS: Record<string, Set<string>> = {
  git: new Set(['commit', 'push', 'merge', 'rebase', 'reset', 'checkout', 'switch', 'restore', 'clean', 'add', 'rm', 'mv', 'apply', 'am', 'cherry-pick', 'revert', 'stash', 'tag', 'branch', 'pull', 'fetch', 'clone', 'init', 'gc', 'prune', 'filter-branch', 'worktree', 'submodule', 'config', 'remote']),
  gh: new Set(['pr', 'issue', 'release', 'repo', 'api', 'workflow', 'gist', 'secret', 'auth']),
  npm: new Set(['install', 'i', 'ci', 'publish', 'link', 'uninstall', 'update', 'version']),
  pnpm: new Set(['install', 'i', 'add', 'remove', 'publish', 'link', 'update']),
  yarn: new Set(['install', 'add', 'remove', 'publish', 'link', 'upgrade']),
  docker: new Set(['run', 'exec', 'build', 'rm', 'rmi', 'push', 'compose', 'cp', 'load', 'commit']),
  kubectl: new Set(['apply', 'delete', 'create', 'patch', 'edit', 'exec', 'scale', 'rollout']),
  pip: new Set(['install', 'uninstall', 'download', 'wheel']),
  pip3: new Set(['install', 'uninstall', 'download', 'wheel']),
  uv: new Set(['add', 'remove', 'sync', 'lock', 'install', 'venv', 'pip']),
  poetry: new Set(['add', 'remove', 'install', 'update', 'lock', 'publish', 'build']),
  bundle: new Set(['install', 'add', 'remove', 'update']),
  composer: new Set(['install', 'require', 'remove', 'update', 'dump-autoload']),
  cargo: new Set(['install', 'publish', 'add', 'remove', 'new', 'init', 'fix', 'clean']),
  go: new Set(['install', 'get', 'mod', 'work', 'generate', 'clean']),
  dotnet: new Set(['add', 'remove', 'new', 'publish', 'pack', 'clean', 'nuget']),
}

/** Options that take the next word as their value, so it is not read as the subcommand. */
const VALUE_OPTIONS: Record<string, Set<string>> = {
  git: new Set(['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--exec-path', '--super-prefix', '--config-env']),
  gh: new Set(['-R', '--repo']),
  npm: new Set(['-C', '--prefix', '-w', '--workspace', '--userconfig', '--globalconfig', '--registry', '--cache', '--loglevel']),
  pnpm: new Set(['-C', '--dir', '-F', '--filter', '--store-dir', '--registry', '--loglevel', '--config']),
  yarn: new Set(['--cwd', '--registry', '--cache-folder', '--modules-folder']),
  docker: new Set(['-H', '--host', '-c', '--context', '--config', '-l', '--log-level', '--tlscacert', '--tlscert', '--tlskey']),
  kubectl: new Set(['-n', '--namespace', '--context', '--cluster', '--user', '--kubeconfig', '-s', '--server', '--token', '--as', '--as-group', '--request-timeout', '--cache-dir', '-v', '--v']),
  pip: new Set(['--cache-dir', '--log', '--proxy', '--timeout', '--retries', '--exists-action', '--cert', '--client-cert', '--python']),
  pip3: new Set(['--cache-dir', '--log', '--proxy', '--timeout', '--retries', '--exists-action', '--cert', '--client-cert', '--python']),
  uv: new Set(['--directory', '--project', '--config-file', '--cache-dir', '--python', '--color', '--index-url', '--offline']),
  poetry: new Set(['-C', '--directory', '-P', '--project']),
  bundle: new Set(['--gemfile']),
  composer: new Set(['-d', '--working-dir']),
  cargo: new Set(['-Z', '--config', '--color', '--manifest-path']),
  go: new Set(['-C']),
  dotnet: new Set(['--verbosity', '-v']),
}

interface Flags {
  short: string
  long: Set<string>
}

const REFUSED_FLAGS: Record<string, Flags> = {
  sed: { short: 'i', long: new Set(['--in-place']) },
  yq: { short: 'i', long: new Set(['--inplace', '--in-place']) },
  find: { short: '', long: new Set(['-delete', '-exec', '-execdir', '-ok', '-okdir', '-fprint', '-fprintf', '-fls']) },
  fd: { short: 'xX', long: new Set(['--exec', '--exec-batch']) },
  curl: { short: 'oOTD', long: new Set(['--output', '--output-dir', '--remote-name', '--remote-name-all', '--create-dirs', '--upload-file', '--dump-header', '--trace', '--trace-ascii', '--config']) },
  node: { short: 'ep', long: new Set(['--eval', '--print', '--input-type']) },
  python: { short: 'c', long: new Set() },
  python3: { short: 'c', long: new Set() },
  ruby: { short: 'e', long: new Set() },
  php: { short: 'r', long: new Set() },
}

const INTERPRETERS = new Set(['node', 'python', 'python3', 'ruby', 'php'])
const ASKING = new Set(['--version', '-v', '-V', '--help', '-h'])
const WRITING = ['>', '>>', '$(', '`', '<<']
const SPLIT = /&&|\|\||;|&|\||\n/

const subcommandOf = (program: string, args: string[]): string | undefined => {
  const carriers = VALUE_OPTIONS[program] ?? new Set<string>()
  for (let index = 0; index < args.length; ) {
    const word = args[index]
    if (!word.startsWith('-')) return word.toLowerCase()
    index += !word.includes('=') && carriers.has(word) ? 2 : 1
  }
  return undefined
}

const writes = (word: string, flags: Flags): boolean => {
  if (!word.startsWith('-') || word === '-') return false
  if (word.startsWith('--')) return flags.long.has(word.split('=')[0])
  if (flags.long.has(word)) return true
  const cluster = word.slice(1).split('.')[0].split('=')[0]
  return [...cluster].some((c) => flags.short.includes(c))
}

export const judgeCommand = (command: string): FenceVerdict => {
  if (!command.trim()) return { ok: false, why: 'Refused: there is no command here to judge.' }
  for (const mark of WRITING) {
    if (command.includes(mark)) {
      return { ok: false, why: `Refused: \`${mark}\` in a command is a way to write or to run something unseen, and the main thread of a run does not write. Ask a card to do it.` }
    }
  }
  for (const piece of command.split(SPLIT)) {
    const words = piece.trim().split(/\s+/).filter(Boolean)
    if (words.length === 0) continue
    const first = words[0]
    const program = first.split('/').pop() || first
    const head = program === 'gradlew' ? './gradlew' : program
    if (!ALLOWED.has(head) && !ALLOWED.has(program)) {
      return { ok: false, why: `Refused: \`${program}\` is not on the list of things the main thread of a run may run. You may read the project, ask git questions and run its tests and linters; anything that changes the project is a card's job.` }
    }
    const args = words.slice(1)
    const m = args.indexOf('-m')
    const moduleName = INTERPRETERS.has(program) && m >= 0 && args[m + 1] && !args[m + 1].startsWith('-') ? args[m + 1].split('.')[0].toLowerCase() || undefined : undefined
    const judged = moduleName ?? program
    const refused = REFUSED_SUBCOMMANDS[judged]
    if (refused) {
      const subcommand = subcommandOf(judged, moduleName ? args.slice(m + 2) : args)
      if (subcommand && refused.has(subcommand)) {
        return { ok: false, why: `Refused: \`${judged} ${subcommand}\` changes something, and the main thread of a run does not. Ask a card to do it, or say so in your verdict.` }
      }
    }
    const flags = REFUSED_FLAGS[program]
    const flag = flags ? args.find((arg) => writes(arg, flags)) : undefined
    if (flag) {
      return { ok: false, why: `Refused: \`${program} ${flag}\` writes, runs or downloads something, and the main thread of a run does none of those. Ask a card to do it, or say so in your verdict.` }
    }
    const pointed = args.some((arg) => (arg !== '-' && !arg.startsWith('-')) || ASKING.has(arg))
    if (INTERPRETERS.has(program) && !pointed) {
      return { ok: false, why: `Refused: \`${program}\` with nothing to run reads its program from the pipe, which is a way of running code nobody judged. Point it at one of the project's own files or tasks.` }
    }
    if (program === 'awk' && args.some((arg) => arg.includes('system('))) {
      return { ok: false, why: 'Refused: `system(` in an awk program runs a command nobody judged. Read the text with it, and ask a card for anything that has to change.' }
    }
  }
  return { ok: true, why: '' }
}

export const judge = (request: ToolPermission): FenceVerdict => {
  if (request.toolName !== 'Bash') {
    return { ok: false, why: `${request.toolName} is not yours to use: you are the main thread of this run, and doing the work is a card's job. Ask a card for it, or say so in your verdict.` }
  }
  return judgeCommand(typeof request.input.command === 'string' ? request.input.command : '')
}
