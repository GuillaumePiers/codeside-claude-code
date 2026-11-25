import * as fs from 'node:fs'
import * as path from 'node:path'
import { claudeHome } from './History'

/**
 * Slash commands found on disk, with the description and argument hint from their frontmatter, for
 * the suggestions shown while typing `/`. Ported from ClaudeCommandHints.kt.
 *
 * Where the CLI looks: the project's .claude/commands and .claude/skills, the same two in ~/.claude, and
 * those of installed plugins (named `plugin:command`). A command in a sub-folder is `/folder:name`.
 * Once a conversation has started, the CLI's own list (system:init) takes over in the panel.
 */
export interface CommandHint {
  description: string
  argumentHint: string
}

const MAX_COMMANDS = 5000

/** The frontmatter fields of a command or skill file, by name; empty when there is none. */
export const frontmatterOf = (file: string): ((name: string) => string) => {
  let text: string
  try {
    text = fs.readFileSync(file, 'utf8')
  } catch {
    text = ''
  }
  const lines = (/^---\r?\n([\s\S]*?)\r?\n---/.exec(text)?.[1] ?? '').split(/\r?\n/)
  return (name: string): string => {
    const at = lines.findIndex((line) => line.startsWith(`${name}:`))
    if (at < 0) return ''
    const first = (lines[at] ?? '').slice(name.length + 1).trim()
    // A value may go on over the indented lines below it: `>` folds them, `|` keeps their breaks.
    const more: string[] = []
    for (const line of lines.slice(at + 1)) {
      if (line.trim() && !/^\s/.test(line)) break
      more.push(line.trim())
    }
    const block = /^([|>])[-+]?\d*$/.exec(first)?.[1]
    if (block === '|') return more.join('\n').trim()
    const words = [block ? '' : first, ...more].filter(Boolean).join(' ')
    return block ? words : words.replace(/^(['"])(.*)\1$/s, '$2')
  }
}

const frontmatter = (file: string): CommandHint => {
  const field = frontmatterOf(file)
  return { description: field('description'), argumentHint: field('argument-hint') }
}

const commandsIn = (dir: string, prefix: string, into: Map<string, string>): void => {
  let entries: fs.Dirent[]
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true })
  } catch {
    return
  }
  for (const entry of entries) {
    if (into.size >= MAX_COMMANDS) return
    const full = path.join(dir, entry.name)
    if (entry.isDirectory()) commandsIn(full, `${prefix}${entry.name}:`, into)
    else if (entry.name.endsWith('.md')) {
      const id = `${prefix}${entry.name.slice(0, -3)}`
      if (!into.has(id)) into.set(id, full)
    }
  }
}

const skillsIn = (dir: string, prefix: string, into: Map<string, string>): void => {
  let entries: fs.Dirent[]
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true })
  } catch {
    return
  }
  for (const entry of entries) {
    if (into.size >= MAX_COMMANDS) return
    const skill = path.join(dir, entry.name, 'SKILL.md')
    const id = `${prefix}${entry.name}`
    if (entry.isDirectory() && fs.existsSync(skill) && !into.has(id)) into.set(id, skill)
  }
}

/** Installed plugins' folders, from the CLI's own registry; empty when it cannot be read. */
export const pluginFolders = (home: string): { name: string; installPath: string }[] => {
  try {
    const registry = JSON.parse(fs.readFileSync(path.join(home, 'plugins', 'installed_plugins.json'), 'utf8')) as {
      plugins?: Record<string, unknown>
    }
    const plugins = registry.plugins ?? {}
    return Object.entries(plugins).flatMap(([id, installs]) => {
      const list = Array.isArray(installs) ? installs : [installs]
      const installPath = (list[0] as { installPath?: string } | undefined)?.installPath
      return installPath ? [{ name: id.split('@')[0], installPath }] : []
    })
  } catch {
    return []
  }
}

export const scanCommands = (workingDirectory: string): Record<string, CommandHint> => {
  const hints: Record<string, CommandHint> = {}
  for (const [id, file] of commandFiles(workingDirectory)) hints[id] = frontmatter(file)
  return hints
}

/** Every command and skill found, by name, with the file it is written in - in the order the CLI prefers them. */
export const commandFiles = (workingDirectory: string): Map<string, string> => {
  const home = claudeHome()
  const found = new Map<string, string>()
  // The project's own first: a command defined there wins over a personal one of the same name.
  commandsIn(path.join(workingDirectory, '.claude', 'commands'), '', found)
  skillsIn(path.join(workingDirectory, '.claude', 'skills'), '', found)
  commandsIn(path.join(home, 'commands'), '', found)
  skillsIn(path.join(home, 'skills'), '', found)
  for (const plugin of pluginFolders(home)) {
    commandsIn(path.join(plugin.installPath, 'commands'), `${plugin.name}:`, found)
    skillsIn(path.join(plugin.installPath, 'skills'), `${plugin.name}:`, found)
  }
  return found
}
