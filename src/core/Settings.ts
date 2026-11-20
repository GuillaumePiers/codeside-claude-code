/**
 * The panel's settings, kept across restarts. The hub reads and writes them through a small store
 * (VSCode's globalState in the extension, a plain object in tests), the way the original kept them in
 * ClaudePreferences.kt.
 *
 * Each field is what the page sends with its set* message. Unset means "the panel's own default".
 */
export interface SettingsData {
  model: string
  effort: string
  /** What new tabs start in; empty is Claude Code's own `permissions.defaultMode` (see ClaudeSettings.ts). */
  mode: string
  newTabModel: string
  newTabEffort: string
  composerLayout?: string
  pasteCollapse?: string
  sendKey?: string
  calmVivid?: number
  hiddenIndicators?: string[]
  language?: string
  restoreTabs?: boolean
  shareEditor?: boolean
  spellcheck?: boolean
  theme?: string
  textSize?: number
  customModels?: string[]
  sounds?: { muted: string[]; volumes: Record<string, number> }
  /** What the improve button asks by, in the person's own words; empty is the built-in text. */
  improveInstructions?: string
}

export interface SettingsStore {
  get(): Partial<SettingsData> | undefined
  set(value: SettingsData): void
}

export const DEFAULTS: SettingsData = {
  model: '',
  effort: '',
  mode: '',
  newTabModel: '',
  newTabEffort: '',
}

export class Settings {
  private data: SettingsData

  constructor(private readonly store?: SettingsStore) {
    this.data = { ...DEFAULTS, ...(store?.get() ?? {}) }
  }

  get value(): Readonly<SettingsData> {
    return this.data
  }

  update(change: Partial<SettingsData>): void {
    this.data = { ...this.data, ...change }
    this.store?.set(this.data)
  }

  /** What a new tab starts with: what is pinned for new tabs, otherwise the last choice. */
  get starting(): { model: string; effort: string; mode: string } {
    return {
      model: this.data.newTabModel || this.data.model,
      effort: this.data.newTabEffort || this.data.effort,
      mode: this.data.mode,
    }
  }
}
