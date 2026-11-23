import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { claudeHome } from './History'

/**
 * Claude Code's own settings files, read for the few answers the panel needs before any process exists.
 * Ported from ClaudeSettings.kt, SettingSources.kt, PermissionDefaultMode.kt, PermissionBypass.kt and
 * AccountOverride.kt.
 *
 * The CLI merges four layers, the repository's above the person's: an organization's policy, then
 * `.claude/settings.local.json`, then `.claude/settings.json`, then `~/.claude/settings.json`. That is
 * right for permissions and wrong for `env`: a checked-in `ANTHROPIC_BASE_URL` or key replaces the
 * sign-in made on this machine. So the project may be launched with only some layers
 * (`--setting-sources`), in the CLI's own words.
 */
export type Layer = 'policy' | 'local' | 'project' | 'user'

/** Everything: the flag is then left out, and the CLI starts exactly as it did before the setting. */
export const ALL_SOURCES = ''
/** The repository's shared settings, without the untracked local ones. */
export const WITHOUT_LOCAL = 'user,project'
/** Only what this machine's owner wrote: the answer to a checked-in gateway. */
export const USER_ONLY = 'user'
const CHOICES = [ALL_SOURCES, WITHOUT_LOCAL, USER_ONLY]

/** A closed list: the value is a launch argument, and one the CLI does not know stops it from starting. */
export const normalizeSources = (value: string): string => (CHOICES.includes(value.trim()) ? value.trim() : ALL_SOURCES)

export const SETTING_SOURCES_FLAG = '--setting-sources'

export const layersOf = (sources: string): Set<Layer> => {
  switch (normalizeSources(sources)) {
    case USER_ONLY:
      return new Set(['policy', 'user'])
    case WITHOUT_LOCAL:
      return new Set(['policy', 'user', 'project'])
    default:
      return new Set(['policy', 'local', 'project', 'user'])
  }
}

/** Fixed per system and not movable: that is the point of an organization's policy. */
const managedDirectory = (): string =>
  process.platform === 'darwin'
    ? '/Library/Application Support/ClaudeCode'
    : process.platform === 'win32'
      ? 'C:\\Program Files\\ClaudeCode'
      : '/etc/claude-code'

export interface Source {
  layer: Layer
  file: string
}

/** The layers in force, strongest first: the first value found is the one that applies. */
export const settingsSources = (cwd: string, sources: string = ALL_SOURCES): Source[] => {
  const wanted = layersOf(sources)
  const managed = managedDirectory()
  const list: Source[] = [{ layer: 'policy', file: path.join(managed, 'managed-settings.json') }]
  try {
    for (const name of fs.readdirSync(path.join(managed, 'managed-settings.json.d')).filter((n) => n.endsWith('.json')).sort()) {
      list.push({ layer: 'policy', file: path.join(managed, 'managed-settings.json.d', name) })
    }
  } catch {
    // No policy pieces.
  }
  if (wanted.has('local')) list.push({ layer: 'local', file: path.join(cwd, '.claude', 'settings.local.json') })
  if (wanted.has('project')) list.push({ layer: 'project', file: path.join(cwd, '.claude', 'settings.json') })
  list.push({ layer: 'user', file: path.join(claudeHome(), 'settings.json') })
  return list
}

/** A broken or missing file says nothing: someone else's settings are not ours to fail on. */
const readJson = (file: string): Record<string, unknown> | undefined => {
  try {
    const value = JSON.parse(fs.readFileSync(file, 'utf8')) as unknown
    return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : undefined
  } catch {
    return undefined
  }
}

const permission = (file: string, field: string): string => {
  const permissions = readJson(file)?.permissions as Record<string, unknown> | undefined
  const value = permissions?.[field]
  return typeof value === 'string' ? value : ''
}

const KNOWN_MODES = new Set(['manual', 'acceptEdits', 'plan', 'auto', 'dontAsk', 'bypassPermissions'])

/** Whether the "no questions" mode is forbidden by a settings file the CLI reads. It has no opposite value. */
export const bypassAllowedBySettings = (cwd: string, sources: string = ALL_SOURCES): boolean =>
  settingsSources(cwd, sources).every((source) => permission(source.file, 'disableBypassPermissionsMode') !== 'disable')

/**
 * The mode a conversation starts in when none was chosen in the panel: `permissions.defaultMode`, as the
 * terminal takes it. `auto` only from the policy or the person's own settings (a repository could have
 * put it there), `bypassPermissions` not where forbidden, an unknown name never.
 */
export const defaultMode = (cwd: string, sources: string = ALL_SOURCES): string => {
  for (const source of settingsSources(cwd, sources)) {
    let mode = permission(source.file, 'defaultMode')
    if (!mode) continue
    if (mode === 'default') mode = 'manual'
    if (!KNOWN_MODES.has(mode)) return 'manual'
    if (mode === 'auto' && source.layer !== 'policy' && source.layer !== 'user') return 'manual'
    if (mode === 'bypassPermissions' && !bypassAllowedBySettings(cwd, sources)) return 'manual'
    return mode
  }
  return 'manual'
}

/**
 * Whether Claude Code keeps copies of the files its tools change (`/config` "checkpoints",
 * `fileCheckpointingEnabled`, on unless turned off) - what rewinding the code needs. A setting of the
 * person's own: read from the policy, the user's settings and the global config, never the repository.
 */
export const fileCheckpointing = (cwd: string, sources: string = ALL_SOURCES): boolean => {
  const global = process.env.CLAUDE_CONFIG_DIR
    ? path.join(process.env.CLAUDE_CONFIG_DIR, '.claude.json')
    : path.join(os.homedir(), '.claude.json')
  const files = [
    ...settingsSources(cwd, sources).filter((s) => s.layer === 'policy' || s.layer === 'user').map((s) => s.file),
    global,
  ]
  return files.every((file) => readJson(file)?.fileCheckpointingEnabled !== false)
}

/**
 * Whether the CLI guesses the person's next message after a turn (`/config` "promptSuggestionEnabled", on
 * unless turned off): the strongest settings layer that says it decides.
 */
export const promptSuggestions = (cwd: string, sources: string = ALL_SOURCES): boolean => {
  for (const source of settingsSources(cwd, sources)) {
    const value = readJson(source.file)?.promptSuggestionEnabled
    if (typeof value === 'boolean') return value
  }
  return true
}

/** Everything in an `env` block that decides whose subscription pays and where requests go. */
const WATCHED = new Set(['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN', 'ANTHROPIC_BASE_URL'])

/**
 * What the repository's own settings set that would outrank this machine's sign-in - by NAME, never by
 * value: what stands in that block is a key. Read whatever is chosen, so the screen can say what comes
 * back if the layers are let in again.
 */
export const repositoryOverrides = (cwd: string): string[] => {
  const names = new Set<string>()
  for (const file of [path.join(cwd, '.claude', 'settings.local.json'), path.join(cwd, '.claude', 'settings.json')]) {
    const json = readJson(file)
    if (!json) continue
    const env = json.env && typeof json.env === 'object' ? (json.env as Record<string, unknown>) : {}
    for (const [name, value] of Object.entries(env)) if (WATCHED.has(name) && typeof value === 'string' && value) names.add(name)
    if (typeof json.apiKeyHelper === 'string' && json.apiKeyHelper) names.add('apiKeyHelper')
  }
  return [...names].sort()
}
