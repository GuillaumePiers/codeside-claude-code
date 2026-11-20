import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { type Layer, settingsSources } from './ClaudeSettings'

/**
 * Claude Code's own settings - what `/config` changes in a terminal - for the screen `/config` opens in
 * the panel. Ported from ClaudeConfig.kt and ClaudeConfigDesk.kt.
 *
 * The list of keys and their choices comes from the CLI itself (`/config` with no argument prints
 * `key=a|b|c` lines), so a setting a new version adds shows up by itself. The values are read from the
 * files the CLI writes: the settings layers and the global config. A change goes through the CLI too
 * (`/config key=value`), and only with a key it listed and, unless free, a value it listed for it.
 */
export interface Entry {
  key: string
  options: string[]
  free: boolean
}

export const parseCatalog = (text: string): Entry[] => {
  const seen = new Set<string>()
  const entries: Entry[] = []
  for (const raw of text.split('\n')) {
    const match = raw.trim().match(/^([A-Za-z][A-Za-z0-9_]*)=(.+)$/)
    if (!match || seen.has(match[1])) continue
    seen.add(match[1])
    const values = match[2].trim()
    entries.push(
      values.startsWith('<') && values.endsWith('>')
        ? { key: match[1], options: [], free: true }
        : { key: match[1], options: values.split('|').map((v) => v.trim()).filter(Boolean), free: false },
    )
  }
  return entries
}

type Group = 'work' | 'terminal' | 'other'

interface Spec {
  /** A global one lives in ~/.claude.json and the person's own settings; a settings one in any layer. */
  store: 'global' | 'settings'
  path: string[]
  def?: string
  group: Group
  /** The layer the CLI writes it to: a stronger layer holding it locks it. */
  writes?: Layer
  read?: (value: unknown) => string | undefined
  /** A path whose `true` in any layer turns it off, the way the CLI reads it. */
  offWhen?: string[]
}

const scalar = (value: unknown): string | undefined =>
  typeof value === 'string' ? value : typeof value === 'number' || typeof value === 'boolean' ? String(value) : undefined

const g = (key: string, def: string | undefined, group: Group): Spec => ({ store: 'global', path: [key], def, group })
const s = (key: string, def: string | undefined, group: Group): Spec => ({ store: 'settings', path: [key], def, group })
const local = (key: string, def: string | undefined, group: Group): Spec => ({ store: 'settings', path: [key], def, group, writes: 'local' })

const SPECS: Record<string, Spec> = {
  autoCompact: g('autoCompactEnabled', 'true', 'work'),
  checkpoints: g('fileCheckpointingEnabled', 'true', 'work'),
  thinking: s('alwaysThinkingEnabled', 'true', 'work'),
  language: s('language', 'default', 'work'),
  outputStyle: local('outputStyle', 'default', 'work'),
  promptSuggestionEnabled: s('promptSuggestionEnabled', 'true', 'work'),
  workflows: { store: 'settings', path: ['enableWorkflows'], group: 'work', offWhen: ['disableWorkflows'] },
  workflowKeywordTriggerEnabled: s('workflowKeywordTriggerEnabled', 'true', 'work'),
  workflowSizeGuideline: s('workflowSizeGuideline', undefined, 'work'),
  useAutoModeDuringPlan: s('useAutoModeDuringPlan', 'true', 'work'),
  worktreeBaseRef: { store: 'settings', path: ['worktree', 'baseRef'], def: 'fresh', group: 'work' },
  switchModelsOnFlag: {
    store: 'settings',
    path: ['switchModelsOnFlag'],
    group: 'work',
    read: (value) => (value === true ? 'Switch automatically' : value === false ? 'Ask each time' : undefined),
  },
  chrome: g('claudeInChromeDefaultEnabled', 'false', 'work'),
  remoteControl: g('remoteControlAtStartup', 'default', 'work'),
  inputNeededNotifEnabled: g('inputNeededNotifEnabled', 'false', 'work'),
  agentPushNotifEnabled: g('agentPushNotifEnabled', 'false', 'work'),
  // What only a terminal draws; in the panel the chips under the input field decide model and mode.
  model: s('model', 'default', 'terminal'),
  permissionMode: { store: 'settings', path: ['permissions', 'defaultMode'], def: 'default', group: 'terminal' },
  theme: g('theme', 'dark', 'terminal'),
  editor: { store: 'global', path: ['editorMode'], def: 'normal', group: 'terminal', read: (v) => (scalar(v) === 'emacs' ? 'normal' : scalar(v)) },
  verbose: g('verbose', 'false', 'terminal'),
  tips: local('spinnerTipsEnabled', 'true', 'terminal'),
  reduceMotion: local('prefersReducedMotion', 'false', 'terminal'),
  recap: s('awaySummaryEnabled', undefined, 'terminal'),
  timeFormat: s('timeFormat', 'auto', 'terminal'),
  turnDuration: g('showTurnDuration', 'true', 'terminal'),
  progressBar: g('terminalProgressBarEnabled', 'true', 'terminal'),
  notifChannel: g('preferredNotifChannel', 'auto', 'terminal'),
  autoScroll: g('autoScrollEnabled', 'true', 'terminal'),
  copyFullResponse: g('copyFullResponse', 'false', 'terminal'),
  copyOnSelect: g('copyOnSelect', 'true', 'terminal'),
  gitignore: g('respectGitignore', 'true', 'terminal'),
  defaultToAgentsView: g('defaultToAgentsView', 'false', 'terminal'),
  leftArrowOpensAgents: g('leftArrowOpensAgents', 'true', 'terminal'),
  externalEditorContext: g('externalEditorContext', 'false', 'terminal'),
  prStatus: g('prStatusFooterEnabled', 'true', 'terminal'),
  autoInstallIdeExtension: g('autoInstallIdeExtension', 'true', 'terminal'),
}
const ORDER = Object.keys(SPECS)
const STRENGTH: Layer[] = ['policy', 'local', 'project', 'user']

export interface Setting {
  key: string
  options: string[]
  free?: boolean
  value?: string
  group: Group
  lockedBy?: Layer
  projectOnly?: boolean
}

const readObject = (file: string): Record<string, unknown> => {
  try {
    const value = JSON.parse(fs.readFileSync(file, 'utf8')) as unknown
    return value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {}
  } catch {
    return {}
  }
}

const at = (root: Record<string, unknown>, keys: string[]): unknown => {
  let current: unknown = root
  for (const key of keys) {
    if (!current || typeof current !== 'object') return undefined
    current = (current as Record<string, unknown>)[key]
  }
  return current === null ? undefined : current
}

export const globalConfigFile = (): string =>
  process.env.CLAUDE_CONFIG_DIR ? path.join(process.env.CLAUDE_CONFIG_DIR, '.claude.json') : path.join(os.homedir(), '.claude.json')

/** The value in force and the layer it came from (none for a default or the global config). */
const valueOf = (spec: Spec, layers: [Layer, Record<string, unknown>][], global: Record<string, unknown>): [string | undefined, Layer | undefined] => {
  const usable = spec.store === 'global' ? layers.filter(([layer]) => layer === 'policy' || layer === 'user') : layers
  if (spec.offWhen) {
    const off = usable.find(([, settings]) => at(settings, spec.offWhen!) === true)
    if (off) return ['false', off[0]]
  }
  for (const [layer, settings] of usable) {
    const stored = at(settings, spec.path)
    if (stored !== undefined) return [(spec.read ?? scalar)(stored), layer]
  }
  if (spec.store === 'global') {
    const stored = at(global, spec.path)
    if (stored !== undefined) return [(spec.read ?? scalar)(stored), undefined]
  }
  return [spec.def, undefined]
}

export const settingsOf = (catalog: Entry[], cwd: string, sources: string): Setting[] => {
  const layers = settingsSources(cwd, sources).map((source) => [source.layer, readObject(source.file)] as [Layer, Record<string, unknown>])
  const global = readObject(globalConfigFile())
  const rank = (key: string): number => (ORDER.includes(key) ? ORDER.indexOf(key) : Number.MAX_SAFE_INTEGER)
  return [...catalog]
    .sort((a, b) => rank(a.key) - rank(b.key))
    .map((entry) => {
      const spec = SPECS[entry.key]
      const base = { key: entry.key, options: entry.options, ...(entry.free ? { free: true } : {}) }
      if (!spec) return { ...base, group: 'other' as const }
      const [value, layer] = valueOf(spec, layers, global)
      const writes = spec.writes ?? 'user'
      const locked = layer !== undefined && STRENGTH.indexOf(layer) < STRENGTH.indexOf(writes) ? layer : undefined
      return {
        ...base,
        ...(value !== undefined ? { value } : {}),
        group: spec.group,
        ...(locked ? { lockedBy: locked } : {}),
        ...(spec.writes === 'local' ? { projectOnly: true } : {}),
      }
    })
}

/** The `/config key=value` line, or undefined for a key or value the CLI did not list. */
export const commandFor = (catalog: Entry[], key: string, value: string): string | undefined => {
  const entry = catalog.find((e) => e.key === key)
  const line = value.replace(/[\r\n]+/g, ' ').trim()
  if (!entry || !line || (!entry.free && !entry.options.includes(line))) return undefined
  return `/config ${key}=${line}`
}
