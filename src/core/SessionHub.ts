import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { parseUsage } from './Usage'
import { AlertThrottle, SOUND_FILES } from './Sounds'
import * as path from 'node:path'
import { ClaudeProcess } from './ClaudeProcess'
import { claudeHome, conversationFiles, listConversations, readPage, transcriptFile } from './History'
import { scanCommands } from './Commands'
import { Plugins } from './Plugins'
import { FORK_WHOLE, type ForkOrigin, inheritedUuids, resolveFork, seamEvent } from './Fork'
import { type QueueEntry, SessionQueue } from './Queue'
import { runShell } from './Shell'
import { ALLOW_BYPASS_FLAG, supportsFlag } from './CliHelp'
import {
  SETTING_SOURCES_FLAG,
  bypassAllowedBySettings,
  defaultMode,
  normalizeSources,
  repositoryOverrides,
} from './ClaudeSettings'
import { listProjectFiles } from './Files'
import { StatsCollector } from './stats/StatsCollector'
import { StatsLedger } from './stats/StatsLedger'
import { TranscriptTokens, millions } from './stats/TranscriptTokens'
import { type EditorSnapshot, descriptor, reminder } from './EditorContext'
import { Settings, type SettingsStore } from './Settings'
import {
  ASK_DISMISSED,
  ASK_TOOL,
  KEEP_PLANNING,
  PLAN_TOOL,
  type ToolPermission,
  allow,
  command,
  deny,
  parsePermission,
  rememberRules,
  target,
} from './Permissions'

/**
 * The extension's side of the panel, independent of VSCode so it can be tested on its own.
 *
 * It plays the part of the original ClaudeSessionHub.kt: it answers the page's messages
 * (webview/src/protocol.ts, WebviewMessage) and sends back ShellMessages. This first version covers
 * the core loop only: open a tab, send a message, stream the agent's answer, stop a turn.
 */
export interface HubOptions {
  cwd: string
  executable: string
  version: string
  post: (message: unknown) => void
  log: (line: string) => void
  /** Where settings are kept between restarts; in memory only when absent. */
  store?: SettingsStore
  /**
   * This project's own settings (VSCode's workspaceState): which of Claude Code's settings layers its
   * conversations load. The project's rather than the machine's: "this repository sets a gateway I do
   * not want" is a fact about the repository.
   */
  projectStore?: { get(): ProjectSettings | undefined; set(value: ProjectSettings): void }
  /** Where the statistics are kept for the whole machine (a JSON file); in memory only when absent. */
  statsFile?: string
  /** The editor's name, shown under a shared picture of the statistics. */
  ideName?: string
  /**
   * Where this project's open tabs and drafts are kept between restarts (VSCode's workspaceState), so
   * they come back when the project is opened again.
   */
  tabStore?: { get(): SavedTabs | undefined; set(value: SavedTabs): void }
  /** What only the editor can do. Optional so the hub runs without VSCode in tests. */
  editor?: {
    /** Whether the editor's colour theme is dark, for the panel's "as in the editor" theme. */
    isDark: () => boolean
    /** The editor's display language, e.g. 'fr'. */
    language: () => string
    /** The editor's code font, used for code in the panel. */
    monoFamily: () => string
    /** What the editor shows right now, or undefined when no file the agent can read is open. */
    snapshot: () => EditorSnapshot | undefined
    /** Runs a command in a terminal the person can see; resolves when that terminal is closed. */
    runInTerminal: (name: string, command: string, args: string[]) => Promise<void>
    /** Remembers the path to the CLI given by hand (the codeside.claudePath setting). */
    setExecutablePath: (path: string) => Promise<void>
    /** Moves files or folders to the system trash. */
    trash: (paths: string[]) => Promise<void>
    /** Writes unsaved files to disk, so the agent reads what is on screen. */
    saveAll: () => Promise<void>
    openFile: (filePath: string, line?: number, column?: number) => void
    openExternal: (url: string) => void
    clipboardWrite: (text: string) => void
    /** Whether the person is not looking at the panel: VSCode's window is not in front or the panel is hidden. */
    isAway: () => boolean
    /** Plays one of the panel's sound files (see Sounds.ts) at a volume from 0 to 100. */
    playSound: (file: string, volume: number) => void
  }
}

type Message = Record<string, unknown> & { type?: string }

const str = (value: unknown): string => (typeof value === 'string' ? value : '')

export interface ProjectSettings {
  settingSources?: string
}

/** What a tab keeps between restarts. */
interface TabState {
  id: string
  title: string
  conversationId?: string
  model: string
  effort: string
  mode: string
  /** The tab it was forked from; absent for a root tab. */
  parentId?: string
  /** The root of the chain: forks and forks of forks share it. */
  groupId?: string
  depth?: number
  quote?: string
  /** Where the fork comes from, fixed when it was made (see Fork.ts). */
  fork?: ForkOrigin
  /** Fast mode asked for this conversation alone. */
  fast?: boolean
}

export interface SavedTabs {
  tabs: TabState[]
  activeTab: string
  drafts: Record<string, unknown>
}

interface Tab extends TabState {
  process?: ClaudeProcess
  status: 'idle' | 'running'
}

/** How long a side question (`/btw`) is waited for: a call to the model over the whole conversation. */
const SIDE_QUESTION_TIMEOUT_MS = 660_000
/** The earlier exchanges of a `/btw` thread passed on, and how long each may be. */
const SIDE_HISTORY_KEPT = 10
const SIDE_TEXT_LIMIT = 20_000

/** The seam put back where a born fork's own part begins: after the line it was cut at. */
const withSeam = (events: Record<string, unknown>[], fork: ForkOrigin): Record<string, unknown>[] => {
  if (!fork.at) return [seamEvent(fork), ...events]
  const at = events.findIndex((event) => event.uuid === fork.at)
  return at < 0 ? events : [...events.slice(0, at + 1), seamEvent(fork), ...events.slice(at + 1)]
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i

export class SessionHub {
  private readonly tabs = new Map<string, Tab>()
  private activeTab = ''
  /** Questions waiting for a person. Permission cards by request id; plans and asks by tool_use_id. */
  private readonly permissions = new Map<string, { tab: Tab; request: ToolPermission }>()
  private readonly plans = new Map<string, { tab: Tab; request: ToolPermission }>()
  private readonly asks = new Map<string, { tab: Tab; request: ToolPermission }>()
  private readonly alertThrottle = new AlertThrottle()
  private readonly settings: Settings
  private executable: string
  private drafts: Record<string, unknown> = {}
  private readonly plugins: Plugins
  private readonly ledger: StatsLedger
  private readonly tokens: TranscriptTokens
  private readonly stats: StatsCollector
  private readonly queue = new SessionQueue()
  /** Side questions still out, by the page's id: the tab and the control request answering it. */
  private readonly asides = new Map<string, { tab: Tab; requestId: string }>()
  /** Launch flags the installed CLI knows, read from its --help when the page opens. */
  private flags = { settingSources: false, allowBypass: false }
  /** Asked once; a miss lets the next sign-in check ask again. */
  private modelsAsked = false
  private filesSentAt = 0

  constructor(private readonly options: HubOptions) {
    this.settings = new Settings(options.store)
    this.executable = options.executable
    this.ledger = new StatsLedger(options.statsFile, options.log)
    this.tokens = new TranscriptTokens(this.ledger, () => path.join(claudeHome(), 'projects'))
    this.stats = new StatsCollector({
      ledger: this.ledger,
      tokens: this.tokens,
      cwd: options.cwd,
      ide: options.ideName ?? 'VS Code',
      transcriptFile: (id) => transcriptFile(options.cwd, id),
    })
    this.plugins = new Plugins({
      executable: () => this.executable,
      cwd: options.cwd,
      post: options.post,
      log: options.log,
      onInstalled: (enabled) => this.stats.notePlugins(enabled),
    })
    this.restoreTabs()
  }

  /**
   * The tabs open when the project was last closed come back, drafts included - not their processes:
   * each conversation starts its CLI again on its next message, with --resume.
   */
  private restoreTabs(): void {
    if (this.settings.value.restoreTabs === false) return
    const saved = this.options.tabStore?.get()
    if (!saved) return
    for (const tab of saved.tabs) {
      this.tabs.set(tab.id, { ...tab, status: 'idle' })
    }
    this.activeTab = saved.activeTab
    this.drafts = saved.drafts ?? {}
  }

  /** Written on every change, so a crash loses nothing either. */
  private saveTabs(): void {
    this.options.tabStore?.set({
      tabs: [...this.tabs.values()].map(({ id, title, conversationId, model, effort, mode, parentId, groupId, depth, quote, fork, fast }) => ({
        id,
        title,
        conversationId,
        model,
        effort,
        mode,
        ...(fast ? { fast } : {}),
        ...(parentId ? { parentId, groupId, depth, quote, fork } : {}),
      })),
      activeTab: this.activeTab,
      drafts: this.drafts,
    })
  }

  /** The open file or the selection changed: the chip next to the input field follows. */
  editorChanged(): void {
    const snapshot = this.options.editor?.snapshot()
    this.options.post({ type: 'editorContext', ...(snapshot ? { context: descriptor(snapshot) } : {}) })
  }

  /** "Send to Codeside" from the editor: a reference to the selection goes into the input field. */
  sendSelection(selection: Record<string, unknown>): void {
    this.options.post({ type: 'selection', ...selection })
  }

  /** The editor's theme changed: the panel follows it unless a theme was chosen in its settings. */
  themeChanged(): void {
    this.options.post(this.themeMessage())
  }

  handle(message: Message): void {
    const sessionId = str(message.sessionId)
    switch (message.type) {
      case 'ready':
        void this.attach()
        return
      case 'prompt':
        this.prompt(sessionId, message)
        return
      case 'newSession':
        this.open(sessionId, message)
        return
      case 'queuePrompt':
        this.enqueue(sessionId, message)
        return
      case 'unqueuePrompt':
        this.queue.remove(sessionId, str(message.id))
        this.options.post(this.queue.message(sessionId))
        return
      case 'takeQueued':
        this.takeQueued(sessionId, str(message.id))
        return
      case 'reorderQueue':
        this.queue.reorder(sessionId, Array.isArray(message.ids) ? message.ids.map(String) : [])
        this.options.post(this.queue.message(sessionId))
        return
      case 'bash':
        void this.bash(sessionId, str(message.id), str(message.command))
        return
      case 'sideQuestion':
        void this.sideQuestion(sessionId, str(message.id), str(message.question), message.history)
        return
      case 'sideQuestionCancel': {
        const aside = this.asides.get(str(message.id))
        if (aside) aside.tab.process?.cancel(aside.requestId)
        return
      }
      case 'renameSession':
      case 'nameSession':
        this.tab(sessionId).title = str(message.title)
        this.options.post(this.sessionsMessage())
        this.options.post({ type: 'sessionTitle', sessionId, title: str(message.title) })
        return
      case 'tabShown':
        this.activeTab = sessionId
        this.saveTabs()
        return
      case 'saveDraft':
        if (message.draft) this.drafts[sessionId] = message.draft
        else delete this.drafts[sessionId]
        this.saveTabs()
        return
      case 'permissionDecision':
        this.decide(str(message.id), str(message.decision))
        return
      case 'planDecision':
        this.decidePlan(sessionId, str(message.id), str(message.decision), str(message.message))
        return
      case 'askAnswer':
        this.answerAsk(sessionId, str(message.id), message.answers, str(message.text))
        return
      case 'askDismiss':
        this.dismissAsk(str(message.id))
        return
      case 'history':
        this.options.post(this.historyMessage())
        return
      case 'refreshUsage': {
        const tab = this.tabs.get(sessionId) ?? this.tabs.get(this.activeTab)
        if (tab) void this.refreshUsage(tab)
        return
      }
      case 'checkAuth':
        void this.sendAuth()
        return
      case 'login':
      case 'logout':
        void this.signIn(message.type)
        return
      case 'setExecutablePath':
        void this.setExecutablePath(str(message.path))
        return
      case 'deleteConversation':
        void this.deleteConversation(str(message.id))
        return
      case 'resumeSession':
        this.resume(sessionId, str(message.conversationId), str(message.title))
        return
      case 'historyPage':
        this.historyPage(sessionId, str(message.before) || undefined)
        return
      case 'stop':
        this.tabs.get(sessionId)?.process?.interrupt()
        return
      case 'kill':
        this.tabs.get(sessionId)?.process?.kill()
        return
      case 'closeSession':
        this.close(sessionId)
        return
      case 'setMode':
        this.change(sessionId, 'mode', str(message.mode))
        return
      case 'setModel':
        this.change(sessionId, 'model', str(message.model))
        return
      case 'setEffort':
        this.change(sessionId, 'effort', str(message.effort))
        return
      case 'setDefaultMode':
        this.settings.update({ mode: str(message.mode) })
        this.options.post(this.newTabDefaults())
        return
      // The pins for every tab after this one; a pick in a tab's chip is `setModel`/`setEffort`.
      case 'setDefaultModel':
        this.settings.update({ newTabModel: str(message.model) })
        this.options.post(this.newTabDefaults())
        return
      case 'setDefaultEffort':
        this.settings.update({ newTabEffort: str(message.effort) })
        this.options.post(this.newTabDefaults())
        return
      case 'setFastMode':
        this.setFastMode(sessionId, message.on === true)
        return
      case 'askSettingSources':
        void this.sendSettingSources(true)
        return
      case 'setSettingSources':
        this.options.projectStore?.set({ ...this.options.projectStore.get(), settingSources: normalizeSources(str(message.value)) })
        void this.sendSettingSources(false)
        void this.sendModeAvailability()
        this.options.post(this.newTabDefaults())
        return
      case 'setComposerLayout':
        this.settings.update({ composerLayout: str(message.layout) })
        return
      case 'setPasteCollapse':
        this.settings.update({ pasteCollapse: str(message.lines) })
        return
      case 'setSendKey':
        this.settings.update({ sendKey: str(message.key) })
        return
      case 'setCalmColors': {
        const vivid = typeof message.vivid === 'number' ? message.vivid : 100
        this.settings.update({ calmVivid: vivid })
        this.options.post({ type: 'calmColors', vivid })
        return
      }
      case 'setHiddenIndicators': {
        const hidden = Array.isArray(message.hidden) ? message.hidden.map(String) : []
        this.settings.update({ hiddenIndicators: hidden })
        this.options.post({ type: 'indicators', hidden })
        return
      }
      case 'setCustomModels': {
        const models = Array.isArray(message.models) ? message.models.map(String) : []
        this.settings.update({ customModels: models })
        this.options.post({ type: 'customModels', models })
        return
      }
      case 'setLanguage':
        this.settings.update({ language: str(message.language) })
        this.options.post({ type: 'locale', language: str(message.language), ideLanguage: this.ideLanguage() })
        return
      case 'setRestoreTabs':
      case 'setShareEditor':
      case 'setSpellcheck': {
        const key = ({ setRestoreTabs: 'restoreTabs', setShareEditor: 'shareEditor', setSpellcheck: 'spellcheck' } as const)[message.type]
        this.settings.update({ [key]: message.on === true })
        this.options.post({ type: key, on: message.on === true })
        return
      }
      case 'setTheme':
        this.settings.update({ theme: str(message.theme) })
        this.options.post(this.themeMessage())
        return
      case 'setTextSize':
        this.settings.update({ textSize: typeof message.size === 'number' ? message.size : undefined })
        this.options.post(this.typographyMessage())
        return
      case 'soundSettings':
        this.settings.update({
          sounds: {
            muted: Array.isArray(message.muted) ? message.muted.map(String) : [],
            volumes: (message.volumes as Record<string, number>) ?? {},
          },
        })
        return
      case 'openFile':
        this.options.editor?.openFile(
          str(message.path),
          typeof message.line === 'number' ? message.line : undefined,
          typeof message.column === 'number' ? message.column : undefined,
        )
        return
      case 'openExternal':
        this.options.editor?.openExternal(str(message.url))
        return
      case 'clipboardWrite':
        this.options.editor?.clipboardWrite(str(message.text))
        return
      // The pointer's shape only matters to the JetBrains browser; nothing to do here.
      case 'cursor':
        return
      case 'stat':
        this.stats.noteClientEvent(message)
        return
      case 'statistics':
        this.options.post(this.stats.payload())
        return
      case 'sound':
        this.playSound(message)
        return
      case 'trace':
        this.options.log(`page: ${String(message.message)}`)
        return
      case 'pluginList':
        void this.plugins.list()
        return
      case 'marketplaceList':
        void this.plugins.marketplaces()
        return
      case 'pluginInstall':
        void this.plugins.pluginAction('install', str(message.plugin))
        return
      case 'pluginUninstall':
        void this.plugins.pluginAction('uninstall', str(message.plugin))
        return
      case 'pluginEnable':
        void this.plugins.pluginAction('enable', str(message.plugin))
        return
      case 'pluginDisable':
        void this.plugins.pluginAction('disable', str(message.plugin))
        return
      case 'marketplaceAdd':
        void this.plugins.marketplaceAction('add', str(message.source))
        return
      case 'marketplaceRemove':
        void this.plugins.marketplaceAction('remove', str(message.name))
        return
      default:
        this.options.log(`not handled yet: ${JSON.stringify(message).slice(0, 300)}`)
    }
  }

  /** A sound the page asked for: heard unless the person is looking at the very tab it is about. */
  private playSound(message: Record<string, unknown>): void {
    const sound = str(message.sound)
    const file = SOUND_FILES[sound]
    const volume = typeof message.volume === 'number' ? message.volume : 100
    const editor = this.options.editor
    if (!file || !editor || volume <= 0) return
    if (message.onlyIfAway === true && !editor.isAway()) return
    if (!this.alertThrottle.allow(sound, Date.now())) return
    editor.playSound(file, volume)
    // The open tab lights up too when it called someone who was away (see the calledAway message).
    if (message.onlyIfAway === true && typeof message.sessionId === 'string') {
      this.options.post({ type: 'calledAway', sessionId: message.sessionId, sound })
    }
  }

  dispose(): void {
    for (const tab of this.tabs.values()) tab.process?.kill()
    this.tabs.clear()
    this.stats.dispose()
    this.ledger.dispose()
  }

  // --- The page asks ------------------------------------------------------------

  private async attach(): Promise<void> {
    const auth = await this.authStatus()
    this.options.post([
      {
        type: 'init',
        projectName: path.basename(this.options.cwd),
        workingDirectory: this.options.cwd,
        pluginVersion: this.options.version,
        preferences: this.preferencesMessage(),
        ...(this.settings.value.sounds ? { sounds: this.settings.value.sounds } : {}),
        settingSources: this.settingSources(),
      },
      { type: 'auth', ...auth },
      this.themeMessage(),
      this.typographyMessage(),
      { type: 'locale', language: this.settings.value.language ?? '', ideLanguage: this.ideLanguage() },
      ...(this.options.editor ? [{ type: 'editorContext', ...(this.options.editor.snapshot() ? { context: descriptor(this.options.editor.snapshot()!) } : {}) }] : []),
      ...(this.settings.value.customModels ? [{ type: 'customModels', models: this.settings.value.customModels }] : []),
      this.sessionsMessage(),
      { type: 'activeTab', sessionId: this.activeTab },
      { type: 'drafts', drafts: this.drafts },
      ...[...this.tabs.values()].map((tab) => ({ type: 'sessionTitle', sessionId: tab.id, title: tab.title })),
    ])
    this.replayTabs()
    this.sendCommandHints()
    void this.sendProject()
    this.options.post(this.newTabDefaults())
    for (const tab of this.tabs.values()) if (tab.fast) this.options.post({ type: 'fastMode', sessionId: tab.id, on: true })
    void this.sendFiles(true)
    void this.readFlags().then(() => this.sendModeAvailability())
    if (auth.loggedIn) void this.refreshModels()
  }

  // --- What the panel needs to know about the CLI and the project -------------------

  private settingSources(): string {
    return normalizeSources(this.options.projectStore?.get()?.settingSources ?? '')
  }

  /** The mode a tab starts in: the one chosen for new tabs, otherwise the settings' `defaultMode`. */
  private startingMode(): string {
    return this.settings.value.mode || defaultMode(this.options.cwd, this.settingSources())
  }

  private async readFlags(): Promise<void> {
    const [settingSources, allowBypass] = await Promise.all([
      supportsFlag(this.executable, SETTING_SOURCES_FLAG),
      supportsFlag(this.executable, ALLOW_BYPASS_FLAG),
    ])
    this.flags = { settingSources, allowBypass }
  }

  /** Whether "no questions" may be switched into: the CLI has to allow the switch, and no settings file forbid it. */
  private async sendModeAvailability(): Promise<void> {
    await this.readFlags()
    this.options.post({
      type: 'modeAvailability',
      bypassPermissions: this.flags.allowBypass && bypassAllowedBySettings(this.options.cwd, this.settingSources()),
    })
  }

  /** The settings-sources screen: the choice, what the repository would set (names only), and - asked - whether the CLI knows the flag. */
  private async sendSettingSources(withCapability: boolean): Promise<void> {
    if (withCapability) await this.readFlags()
    this.options.post({
      type: 'settingSources',
      value: this.settingSources(),
      repository: repositoryOverrides(this.options.cwd),
      ...(withCapability ? { supported: this.flags.settingSources } : {}),
    })
  }

  private newTabDefaults(): Record<string, unknown> {
    const v = this.settings.value
    const starting = this.settings.starting
    return {
      type: 'newTabDefaults',
      model: v.newTabModel,
      effort: v.newTabEffort,
      mode: this.startingMode(),
      startingModel: starting.model,
      startingEffort: starting.effort,
      unpinnedModel: v.model,
      unpinnedEffort: v.effort,
    }
  }

  /**
   * The model catalogue as `/model` shows it - decided by the account, the provider and the organization,
   * so asked of the CLI rather than kept here. A live conversation is asked if there is one, otherwise a
   * one-off process (see ClaudeProcess.ping).
   */
  private async refreshModels(): Promise<void> {
    if (this.modelsAsked) return
    this.modelsAsked = true
    const live = [...this.tabs.values()].find((tab) => tab.process)?.process
    let answer: Record<string, unknown> | undefined
    if (live) {
      answer = await live.control('list_models')
    } else {
      const ping = new ClaudeProcess({
        executable: this.executable,
        cwd: this.options.cwd,
        ping: true,
        onEvent: (event) => {
          if (event.type === 'control_response') ping.handleControlResponse(event)
        },
        onStderr: () => {},
        onExit: () => {},
      })
      answer = await ping.control('list_models')
      ping.kill()
    }
    const models = Array.isArray(answer?.models) ? (answer.models as Message[]) : undefined
    if (!models) {
      this.modelsAsked = false
      this.options.log('model catalogue unavailable')
      return
    }
    this.options.post({
      type: 'models',
      account: '',
      models: models
        .filter((model) => str(model.value))
        .map((model) => ({
          value: str(model.value),
          label: str(model.displayName),
          description: str(model.description),
          resolved: str(model.resolvedModel),
          ...(typeof model.disabled === 'boolean' ? { disabled: model.disabled } : {}),
          ...(model.supportsFastMode === true ? { fast: true } : {}),
        })),
    })
  }

  /** How much of the conversation's context window is taken, as the CLI counts it (the `/context` figure). */
  private async refreshContext(tab: Tab): Promise<void> {
    const usage = await tab.process?.control('get_context_usage')
    const used = Number(usage?.totalTokens)
    const max = Number(usage?.maxTokens)
    if (!Number.isFinite(used) || !Number.isFinite(max) || max <= 0) return
    this.options.post({ type: 'context', sessionId: tab.id, used, max })
  }

  /** The project's files for "@" - again after turns, since the agent creates files, but not more than twice a minute. */
  private async sendFiles(force = false): Promise<void> {
    const now = Date.now()
    if (!force && now - this.filesSentAt < 30_000) return
    this.filesSentAt = now
    try {
      this.options.post({ type: 'files', files: await listProjectFiles(this.options.cwd) })
    } catch (error) {
      this.options.log(`the file list could not be read: ${String(error)}`)
    }
  }

  /** Fast mode for this conversation alone: no setting is written, and no next tab starts with it. */
  private setFastMode(sessionId: string, on: boolean): void {
    const tab = this.tab(sessionId)
    tab.fast = on
    void tab.process?.control('apply_flag_settings', { settings: { fastMode: on } })
    this.options.post({ type: 'fastMode', sessionId, on })
    this.saveTabs()
  }

  /** The slash commands on disk, for the suggestions under `/` before a conversation has named its own. */
  private sendCommandHints(): void {
    try {
      const hints = scanCommands(this.options.cwd)
      this.options.post([
        { type: 'commandHints', hints },
        { type: 'commands', commands: Object.keys(hints) },
      ])
    } catch (error) {
      this.options.log(`slash commands could not be read: ${String(error)}`)
    }
  }

  /**
   * Every tab's conversation, played into its feed when the page (re)appears: after a restart, and after
   * the webview was rebuilt. The feed lives in the page; the transcript on disk is its source of truth.
   */
  private replayTabs(): void {
    for (const tab of this.tabs.values()) {
      const sessionId = tab.id
      if (!tab.conversationId && tab.fork) {
        this.replayFork(tab)
        continue
      }
      const file = tab.conversationId ? transcriptFile(this.options.cwd, tab.conversationId) : undefined
      if (!file) continue
      const page = readPage(file)
      const events = tab.fork ? withSeam(page.events, tab.fork) : page.events
      this.options.post([
        { type: 'conversation', sessionId, conversationId: tab.conversationId },
        ...(tab.model ? [{ type: 'model', sessionId, model: tab.model, applied: true, born: true }] : []),
        { type: 'restoreStarted', sessionId, from: 0 },
        ...events.map((event) => ({ type: 'agent', sessionId, event, replay: true })),
        { type: 'restoreFinished', sessionId, upTo: events.length },
        { type: 'replayFinished', sessionId, ...(page.cursor ? { cursor: page.cursor } : {}) },
      ])
    }
  }

  /**
   * A tab opened by the page; a fork when it names a parent. The fork's end is fixed now (see Fork.ts),
   * and what it inherits is played into its feed at once, under the seam that marks where its own part
   * begins. Its process comes up with its first message.
   */
  private open(sessionId: string, message: Message): void {
    const tab = this.tab(sessionId)
    tab.title = str(message.title)
    const parentId = str(message.parentId)
    const parent = parentId ? this.tabs.get(parentId) : undefined
    if (parentId) {
      tab.parentId = parentId
      tab.groupId = parent?.groupId ?? parentId
      tab.depth = (parent?.depth ?? 0) + 1
      tab.quote = str(message.quote) || undefined
      // Field by field: what the request names, otherwise the parent's - a fork is the same conversation.
      tab.model = str(message.model) || parent?.model || tab.model
      tab.effort = str(message.effort) || parent?.effort || tab.effort
      tab.mode = str(message.mode) || parent?.mode || tab.mode
      tab.fast = parent?.fast
      this.stats.noteSessionOpened(sessionId, parentId, tab.groupId, tab.depth)
    }
    this.options.post(this.sessionsMessage())
    if (!parent?.conversationId) return

    const file = transcriptFile(this.options.cwd, parent.conversationId)
    const { origin, missed } = resolveFork(file, parent.conversationId, parent.title, str(message.before) || undefined)
    tab.fork = origin
    this.saveTabs()
    this.replayFork(tab)
    if (missed) this.options.post({ type: 'error', sessionId, message: FORK_WHOLE })
  }

  /** What a fork not yet started inherits, played into its feed, and the seam under it. */
  private replayFork(tab: Tab): void {
    const fork = tab.fork
    if (!fork) return
    const file = transcriptFile(this.options.cwd, fork.source)
    const kept = file ? inheritedUuids(file, fork.at) : new Set<string>()
    const inherited = file ? readPage(file, undefined, Number.MAX_SAFE_INTEGER).events.filter((event) => kept.has(str(event.uuid))) : []
    const events = [...inherited.slice(-200), seamEvent(fork)]
    this.options.post([
      ...(tab.model ? [{ type: 'model', sessionId: tab.id, model: tab.model, applied: true, born: true }] : []),
      { type: 'restoreStarted', sessionId: tab.id, from: 0 },
      ...events.map((event) => ({ type: 'agent', sessionId: tab.id, event, replay: true })),
      { type: 'restoreFinished', sessionId: tab.id, upTo: events.length },
      { type: 'replayFinished', sessionId: tab.id },
    ])
  }

  /** A message as the page sends it, read once: what goes into the queue or straight to the agent. */
  private entryOf(message: Message): QueueEntry & { uuid?: string } {
    const text = str(message.text)
    // What the editor shows at the moment of sending travels along, unless this is a slash command:
    // that is an order to the conversation, and the terminal adds nothing to one either.
    const seen = message.editor === true && !text.trimStart().startsWith('/') ? this.options.editor?.snapshot() : undefined
    return {
      id: str(message.id) || `p-${Date.now()}`,
      text,
      images: Array.isArray(message.images) ? (message.images as { mediaType: string; data: string }[]) : [],
      tokens: message.tokens,
      quotes: Array.isArray(message.quotes) ? message.quotes.map(String) : undefined,
      ...(seen ? { context: reminder(seen), editor: descriptor(seen) } : {}),
      ...(typeof message.uuid === 'string' ? { uuid: message.uuid } : {}),
    }
  }

  /**
   * A message from the page. A slash command while a turn runs waits for it to end: sent mid-turn the
   * CLI hands the agent the bare text rather than running the command.
   */
  private prompt(sessionId: string, message: Message): void {
    const tab = this.tab(sessionId)
    const entry = this.entryOf(message)
    if (!entry.text.trim() && entry.images.length === 0) return
    if (tab.status === 'running' && entry.text.trimStart().startsWith('/')) {
      this.queue.add(sessionId, entry)
      this.options.post(this.queue.message(sessionId))
      return
    }
    this.deliver(tab, entry)
  }

  /** The message into the process, with nothing decided about it any more: the queue sends through here too. */
  private deliver(tab: Tab, entry: QueueEntry & { uuid?: string }): void {
    const sessionId = tab.id
    // The name the message goes into the conversation under, and the one a rewind finds it by.
    const uuid = entry.uuid && UUID.test(entry.uuid) ? entry.uuid : randomUUID()
    // Said into a running turn: the CLI files it between the turn's steps.
    const steering = tab.status === 'running'

    // The page draws the message from this echo, so it is sent back before the agent answers.
    this.options.post({
      type: 'promptEcho',
      sessionId,
      id: entry.id,
      uuid,
      text: entry.text,
      tokens: entry.tokens,
      quotes: entry.quotes,
      ...(steering ? { steering: true } : {}),
      ...(entry.editor ? { editor: entry.editor } : {}),
    })
    this.options.post({ type: 'promptReceived', sessionId, id: entry.id })
    this.stats.notePrompt(sessionId, entry.text, entry.images.length)
    this.setStatus(tab, 'running')

    // Unsaved files are written first, so the agent reads what is on screen (see editor-sync in the original).
    const saved = this.options.editor?.saveAll() ?? Promise.resolve()
    void saved
      .catch((error) => this.options.log(`could not save files before the turn: ${String(error)}`))
      .then(() => {
        const process = tab.process ?? this.start(tab)
        if (!process.sendPrompt(entry.text, entry.images, uuid, entry.context)) {
          this.options.post({ type: 'error', sessionId, message: 'The message could not be sent to claude.' })
          this.setStatus(tab, 'idle')
        }
      })
  }

  // --- The queue ------------------------------------------------------------------

  /** A message to be said when the agent comes free; at once when it already is. */
  private enqueue(sessionId: string, message: Message): void {
    const entry = this.entryOf(message)
    if (!entry.text.trim() && entry.images.length === 0) return
    this.queue.add(sessionId, entry, str(message.before) || undefined)
    this.options.post(this.queue.message(sessionId))
    this.runQueued(this.tab(sessionId))
  }

  /** The pencil on a queued message: back into the field, whole, and out of the queue meanwhile. */
  private takeQueued(sessionId: string, id: string): void {
    const taken = this.queue.takeOut(sessionId, id)
    // Already fired while the press was on its way: the list the page has says so.
    if (!taken) return
    this.options.post(this.queue.message(sessionId))
    this.options.post({
      type: 'queuedTaken',
      sessionId,
      id,
      ...(taken.before ? { before: taken.before } : {}),
      text: taken.entry.text,
      ...(taken.entry.tokens !== undefined ? { tokens: taken.entry.tokens } : {}),
      ...(taken.entry.quotes ? { quotes: taken.entry.quotes } : {}),
    })
  }

  /** The next queued message, when the tab is free to take it. */
  private runQueued(tab: Tab): void {
    if (tab.status === 'running' || !this.tabs.has(tab.id)) return
    const next = this.queue.take(tab.id)
    if (!next) return
    this.options.post(this.queue.message(tab.id))
    this.deliver(tab, next)
  }

  // --- Beside the conversation ------------------------------------------------------

  private sideProgress(tab: Tab, event: Message): void {
    const requestId = str(event.request_id)
    const found = [...this.asides].find(([, aside]) => aside.requestId === requestId)
    if (!found || !str(event.status)) return
    const num = (value: unknown): number | undefined => (typeof value === 'number' ? value : undefined)
    this.options.post({
      type: 'sideProgress',
      sessionId: tab.id,
      id: found[0],
      status: str(event.status),
      ...(num(event.attempt) !== undefined ? { attempt: num(event.attempt) } : {}),
      ...(num(event.max_retries) !== undefined ? { maxRetries: num(event.max_retries) } : {}),
      ...(num(event.retry_delay_ms) !== undefined ? { delayMs: num(event.retry_delay_ms) } : {}),
      ...(num(event.error_status) !== undefined ? { errorStatus: num(event.error_status) } : {}),
    })
  }

  /** `!command`: run by the panel in the project's folder, not by the agent. */
  private async bash(sessionId: string, id: string, command: string): Promise<void> {
    if (!command.trim()) return
    const result = await runShell(command, this.options.cwd)
    this.options.post({ type: 'bashResult', sessionId, id, ...result })
  }

  /**
   * `/btw`: a question beside the conversation, through the CLI's `side_question` control request - the
   * turn is not stopped, no tool runs, nothing is written into the transcript. `history` is the thread's
   * earlier exchanges, which the CLI keeps no copy of.
   */
  private async sideQuestion(sessionId: string, id: string, question: string, history: unknown): Promise<void> {
    if (!id || !question.trim() || this.asides.has(id)) return
    const tab = this.tab(sessionId)
    const process = tab.process ?? this.start(tab)
    const requestId = randomUUID()
    this.asides.set(id, { tab, requestId })
    const exchanges = (Array.isArray(history) ? (history as Message[]) : [])
      .map((exchange) => ({
        question: str(exchange?.question).slice(0, SIDE_TEXT_LIMIT),
        response: str(exchange?.response).slice(0, SIDE_TEXT_LIMIT),
        notice: str(exchange?.notice).slice(0, SIDE_TEXT_LIMIT),
      }))
      .filter((exchange) => exchange.question.trim() && exchange.response.trim())
      .slice(-SIDE_HISTORY_KEPT)
      .map(({ question: q, response, notice }) => ({ question: q, response, ...(notice.trim() ? { fallback_notice: notice } : {}) }))

    const answer = await process.request('side_question', { question, history: exchanges }, SIDE_QUESTION_TIMEOUT_MS, requestId)
    this.asides.delete(id)
    const base = { type: 'sideAnswer', sessionId, id }
    if (answer.response) {
      const text = str(answer.response.response).trim()
      const notice = str((answer.response.refusal_fallback as Message | undefined)?.content).trim()
      if (!text) this.options.post({ ...base, outcome: 'empty' })
      else if (answer.response.synthetic === true) this.options.post({ ...base, outcome: 'empty', text })
      else this.options.post({ ...base, outcome: 'answered', text, ...(notice ? { notice } : {}) })
    } else if (answer.error === 'Side question cancelled') {
      this.options.post({ ...base, outcome: 'cancelled' })
    } else {
      const reason = answer.timedOut ? 'timeout' : answer.ended ? 'ended' : 'refused'
      this.options.post({ ...base, outcome: 'failed', reason, message: answer.error ?? '' })
    }
  }

  /**
   * Model, effort or mode changed for one tab - applied to the running CLI at once, over its control
   * channel, as the original does (set_model, apply_flag_settings, set_permission_mode). With no process
   * up, the value simply goes along as a flag when it starts.
   */
  private change(sessionId: string, key: 'mode' | 'model' | 'effort', value: string): void {
    const tab = this.tab(sessionId)
    if (key === 'mode') {
      this.applyMode(tab, value)
      return
    }
    if (key === 'effort') {
      tab.effort = value
      void tab.process?.control('apply_flag_settings', { settings: ClaudeProcess.effortSettings(value) })
      this.options.post({ type: 'effort', sessionId, effort: value })
      this.saveTabs()
      // The last pick is what an unpinned new tab starts on.
      this.settings.update({ effort: value })
      this.options.post(this.newTabDefaults())
      return
    }
    const previous = tab.model
    tab.model = value
    this.saveTabs()
    const remember = (): void => {
      this.settings.update({ model: value })
      this.options.post(this.newTabDefaults())
    }
    if (!tab.process) {
      this.options.post({ type: 'model', sessionId, model: value, applied: true })
      remember()
      return
    }
    void tab.process.control('set_model', { model: value || 'default' }).then((answer) => {
      if (answer) {
        this.options.post({ type: 'model', sessionId, model: value, applied: true })
        remember()
        void this.refreshContext(tab)
      } else {
        // Refused (or no answer): back to the model that works, so a restart does not bring the failed one up.
        tab.model = previous
        this.saveTabs()
        this.options.post({ type: 'model', sessionId, model: previous, applied: false, error: 'The model could not be switched.' })
      }
    })
  }

  private close(sessionId: string): void {
    this.tabs.get(sessionId)?.process?.kill()
    this.tabs.delete(sessionId)
    this.queue.clear(sessionId)
    this.stats.noteSessionClosed(sessionId)
    delete this.drafts[sessionId]
    this.options.post(this.sessionsMessage())
  }

  // --- The CLI answers ----------------------------------------------------------

  private start(tab: Tab): ClaudeProcess {
    this.options.log(`starting claude for ${tab.id}`)
    const process = new ClaudeProcess({
      executable: this.executable,
      cwd: this.options.cwd,
      model: tab.model,
      effort: tab.effort,
      mode: tab.mode,
      resume: tab.conversationId,
      // A fork not started yet comes up as a new conversation holding its source up to the line it was cut at.
      fork: !tab.conversationId && tab.fork?.at ? { from: tab.fork.source, at: tab.fork.at } : undefined,
      settingSources: this.flags.settingSources ? this.settingSources() || undefined : undefined,
      allowBypass: this.flags.allowBypass,
      onEvent: (event) => this.onEvent(tab, event),
      onStderr: (text) => this.options.log(`claude stderr (${tab.id}): ${text.trim()}`),
      onExit: (code) => {
        this.options.log(`claude exited (${tab.id}) with ${code}`)
        // A process we replaced on purpose has already been forgotten; only report the live one.
        if (tab.process !== process) return
        tab.process = undefined
        this.withdrawAll(tab)
        this.setStatus(tab, 'idle')
        if (code !== 0) this.options.post({ type: 'processExited', sessionId: tab.id, exitCode: code })
      },
    })
    tab.process = process
    if (this.settingSources() && !this.flags.settingSources) {
      this.options.log(`this claude does not know ${SETTING_SOURCES_FLAG}: every settings layer is loaded`)
    }
    if (tab.fast) void process.control('apply_flag_settings', { settings: { fastMode: true } })
    return process
  }

  private onEvent(tab: Tab, event: Record<string, unknown>): void {
    // The control channel is between us and the CLI; the page never sees it as such.
    if (event.type === 'control_request') {
      this.onPermission(tab, event)
      return
    }
    if (event.type === 'control_cancel_request') {
      this.withdraw(str(event.request_id))
      return
    }
    if (event.type === 'control_response') {
      tab.process?.handleControlResponse(event)
      return
    }
    // How a request of ours is getting on: only side questions ask to be told.
    if (event.subtype === 'control_request_progress') {
      this.sideProgress(tab, event)
      return
    }

    if (event.type === 'system' && event.subtype === 'init' && typeof event.session_id === 'string') {
      if (tab.conversationId !== event.session_id) {
        tab.conversationId = event.session_id
        this.options.post({ type: 'conversation', sessionId: tab.id, conversationId: event.session_id })
        this.saveTabs()
        void this.refreshContext(tab)
      }
    }

    // Every event goes to the page untouched: it decides on its own what to draw (see feed/build.ts).
    this.options.post({ type: 'agent', sessionId: tab.id, event })
    if (event.type !== 'stream_event') this.stats.noteEvent(tab.id, event)

    if (event.type === 'result') {
      this.setStatus(tab, 'idle')
      void this.refreshTodayTokens()
      void this.refreshContext(tab)
      void this.sendFiles()
      // After every turn: the subscription windows and the context window size, and the branch.
      void this.refreshUsage(tab)
      void this.sendProject()
    }
  }

  // --- History --------------------------------------------------------------------

  // --- Status line ------------------------------------------------------------------

  /** Asks the running CLI for its usage figures; nothing to ask when no process is up. */
  private async refreshUsage(tab: Tab): Promise<void> {
    const answer = await tab.process?.control('get_usage')
    if (!answer) return
    // account '' is the CLI's ordinary sign-in: the panel files subscription windows by account.
    this.options.post({ type: 'usage', account: '', ...parseUsage(answer) })
  }

  /** Today's tokens across every project, read out of the transcripts: the "tok" figure by the input field. */
  private async refreshTodayTokens(): Promise<void> {
    try {
      this.options.post({ type: 'usage', todayTokens: millions(await this.tokens.refresh()) })
    } catch (error) {
      this.options.log(`the tokens could not be read: ${String(error)}`)
    }
  }

  /** The Git branch for the line under the input field. */
  private sendProject(): Promise<void> {
    return new Promise((resolve) => {
      execFile('git', ['branch', '--show-current'], { cwd: this.options.cwd, timeout: 5_000 }, (error, stdout) => {
        const branch = error ? '' : stdout.trim()
        this.options.post({ type: 'project', ...(branch ? { gitBranch: branch } : {}) })
        resolve()
      })
    })
  }

  // --- Sign-in ----------------------------------------------------------------------

  private async sendAuth(): Promise<void> {
    const auth = await this.authStatus()
    this.options.post({ type: 'auth', ...auth })
    if (auth.loggedIn) void this.refreshModels()
  }

  /**
   * Sign-in and sign-out run the CLI's own `claude auth login|logout` in a terminal, where the browser
   * hand-off and any question it asks can happen. When the terminal closes, the panel is told again.
   *
   * A process reads its credentials once, at start: one that met an expired sign-in would meet it again.
   * So every idle conversation is let go here and comes back on the next message, on the same transcript.
   */
  private async signIn(action: 'login' | 'logout'): Promise<void> {
    if (!this.options.editor) return
    await this.options.editor.runInTerminal(
      action === 'login' ? 'Claude sign-in' : 'Claude sign-out',
      this.executable,
      ['auth', action],
    )
    for (const tab of this.tabs.values()) {
      if (tab.process && tab.status === 'idle') {
        const old = tab.process
        tab.process = undefined
        old.kill()
      }
    }
    await this.sendAuth()
  }

  private async setExecutablePath(path: string): Promise<void> {
    await this.options.editor?.setExecutablePath(path)
    this.executable = path || 'claude'
    this.modelsAsked = false
    await this.sendAuth()
  }

  private historyMessage(): Message {
    return { type: 'history', conversations: this.history(), canDelete: Boolean(this.options.editor) }
  }

  /** A past conversation into the system trash - refused while a tab holds it. */
  private async deleteConversation(id: string): Promise<void> {
    const open = [...this.tabs.values()].some((tab) => tab.conversationId === id)
    let outcome: 'trashed' | 'open' | 'refused' = 'trashed'
    if (open) {
      outcome = 'open'
    } else {
      try {
        const files = conversationFiles(this.options.cwd, id)
        if (files.length > 0) await this.options.editor?.trash(files)
      } catch (error) {
        this.options.log(`could not move conversation ${id} to the trash: ${String(error)}`)
        outcome = 'refused'
      }
    }
    this.options.post({ type: 'historyDeleted', id, outcome })
    this.options.post(this.historyMessage())
  }

  private history(): ReturnType<typeof listConversations> {
    try {
      return listConversations(this.options.cwd)
    } catch (error) {
      this.options.log(`history could not be read: ${String(error)}`)
      return []
    }
  }

  /**
   * Opens a past conversation in a tab: its transcript is replayed into the feed, and the CLI is
   * started with --resume on it when the person writes the next message.
   */
  private resume(sessionId: string, conversationId: string, title: string): void {
    if (!conversationId) return
    const tab = this.tab(sessionId)
    // Whatever ran in this tab before belongs to another conversation.
    if (tab.process) {
      const old = tab.process
      tab.process = undefined
      old.kill()
      this.withdrawAll(tab)
    }
    tab.conversationId = conversationId
    // Another conversation now: whatever this tab was forked from is not its story any more.
    tab.fork = undefined
    if (title) tab.title = title

    this.options.post({ type: 'sessionReset', sessionId })
    this.options.post({ type: 'conversation', sessionId, conversationId })
    this.options.post(this.sessionsMessage())
    if (title) this.options.post({ type: 'sessionTitle', sessionId, title })
    this.setStatus(tab, 'idle')

    const file = transcriptFile(this.options.cwd, conversationId)
    if (!file) {
      this.options.post({ type: 'error', sessionId, message: 'This conversation is no longer on disk.' })
      return
    }
    this.stats.noteResumed(sessionId, conversationId)
    const page = readPage(file)
    // The conversation goes on with the model it was had with, not the panel's default: its messages
    // were sized for that model's context window.
    if (page.model) {
      tab.model = page.model
      this.options.post({ type: 'model', sessionId, model: page.model, applied: true, born: true })
    }
    this.options.post([
      { type: 'restoreStarted', sessionId, from: 0 },
      ...page.events.map((event) => ({ type: 'agent', sessionId, event, replay: true })),
      { type: 'restoreFinished', sessionId, upTo: page.events.length },
      { type: 'replayFinished', sessionId, ...(page.cursor ? { cursor: page.cursor } : {}) },
    ])
  }

  /** Earlier messages of a resumed conversation, when the person scrolls to the top. */
  private historyPage(sessionId: string, before?: string): void {
    const conversationId = this.tabs.get(sessionId)?.conversationId
    const file = conversationId ? transcriptFile(this.options.cwd, conversationId) : undefined
    if (!file) {
      this.options.post({ type: 'historyPage', sessionId, entries: [], before })
      return
    }
    const page = readPage(file, before)
    this.options.post({
      type: 'historyPage',
      sessionId,
      entries: page.events,
      ...(page.cursor ? { cursor: page.cursor } : {}),
      ...(before ? { before } : {}),
    })
  }

  // --- Permissions ----------------------------------------------------------------

  private onPermission(tab: Tab, event: Record<string, unknown>): void {
    const request = parsePermission(event)
    if (!request) {
      // A control request we do not know: refuse it rather than leave the CLI waiting forever.
      const requestId = str(event.request_id)
      this.options.log(`unsupported control request: ${JSON.stringify(event).slice(0, 300)}`)
      tab.process?.send({
        type: 'control_response',
        response: { subtype: 'error', request_id: requestId, error: 'Not supported by this panel' },
      })
      return
    }

    // The plan and the question are drawn by the feed from the tool call itself; we only remember
    // that the CLI is waiting for the answer.
    if (request.toolName === PLAN_TOOL && request.toolUseId) {
      this.plans.set(request.toolUseId, { tab, request })
      return
    }
    if (request.toolName === ASK_TOOL && request.toolUseId && Array.isArray(request.input.questions)) {
      this.asks.set(request.toolUseId, { tab, request })
      return
    }

    this.permissions.set(request.requestId, { tab, request })
    this.options.post({
      type: 'permission',
      id: request.requestId,
      sessionId: tab.id,
      toolName: request.toolName,
      target: target(request.toolName, request.input),
      command: command(request.toolName, request.input),
      mode: tab.mode,
      ...(request.reason ? { reason: request.reason } : {}),
      ...(request.suppressAlwaysAllow ? { rememberable: false } : {}),
      ...(request.agentId ? { agentId: request.agentId } : {}),
    })
  }

  private decide(id: string, decision: string): void {
    const pending = this.permissions.get(id)
    if (!pending) return
    this.permissions.delete(id)
    const { tab, request } = pending
    const response =
      decision === 'deny'
        ? deny('')
        : allow(request.input, decision === 'always' ? rememberRules(request) : [])
    tab.process?.respond(request.requestId, response)
    this.stats.notePermission(request.toolName, decision)
    this.options.post({ type: 'permissionResolved', sessionId: tab.id, id, decision })
  }

  private decidePlan(sessionId: string, itemId: string, decision: string, message: string): void {
    const pending = this.plans.get(itemId)
    if (!pending) {
      // No plan is waiting any more: what was typed under it is an ordinary message.
      if (message.trim()) this.prompt(sessionId, { text: message })
      return
    }
    this.plans.delete(itemId)
    const { tab, request } = pending
    if (decision === 'approve') {
      tab.process?.respond(request.requestId, allow(request.input))
      // Leaving plan mode: carry on with edits accepted, as the terminal offers by default.
      this.applyMode(tab, 'acceptEdits')
    } else {
      tab.process?.respond(request.requestId, deny(message.trim() || KEEP_PLANNING))
    }
    this.stats.notePlan(decision)
    this.options.post({ type: 'planResolved', sessionId: tab.id, id: itemId, decision })
  }

  private answerAsk(sessionId: string, itemId: string, answers: unknown, fallbackText: string): void {
    const pending = this.asks.get(itemId)
    if (!pending) {
      if (fallbackText.trim()) this.prompt(sessionId, { text: fallbackText })
      return
    }
    this.asks.delete(itemId)
    const { tab, request } = pending
    tab.process?.respond(request.requestId, allow({ ...request.input, answers }))
    this.options.post({ type: 'askResolved', sessionId: tab.id, id: itemId, outcome: 'answered' })
  }

  private dismissAsk(itemId: string): void {
    const pending = this.asks.get(itemId)
    if (!pending) return
    this.asks.delete(itemId)
    pending.tab.process?.respond(pending.request.requestId, deny(ASK_DISMISSED))
    this.options.post({ type: 'askResolved', sessionId: pending.tab.id, id: itemId, outcome: 'dismissed' })
  }

  /** The CLI took a question back (the turn was stopped, for instance): close its card. */
  private withdraw(requestId: string): void {
    const permission = this.permissions.get(requestId)
    if (permission) {
      this.permissions.delete(requestId)
      this.options.post({ type: 'permissionResolved', sessionId: permission.tab.id, id: requestId, decision: 'withdrawn' })
      return
    }
    for (const [cards, kind] of [[this.plans, 'plan'], [this.asks, 'ask']] as const) {
      for (const [itemId, pending] of cards) {
        if (pending.request.requestId !== requestId) continue
        cards.delete(itemId)
        if (kind === 'plan') {
          this.options.post({ type: 'planResolved', sessionId: pending.tab.id, id: itemId, decision: 'withdrawn' })
        } else {
          this.options.post({ type: 'askResolved', sessionId: pending.tab.id, id: itemId, outcome: 'withdrawn' })
        }
      }
    }
  }

  /** Everything a tab was waiting on goes when its process does. */
  private withdrawAll(tab: Tab): void {
    for (const [id, pending] of this.permissions) if (pending.tab === tab) this.withdraw(id)
    for (const cards of [this.plans, this.asks]) {
      for (const pending of cards.values()) if (pending.tab === tab) this.withdraw(pending.request.requestId)
    }
  }

  private applyMode(tab: Tab, mode: string): void {
    tab.mode = mode
    tab.process?.setMode(mode)
    this.options.post({ type: 'mode', sessionId: tab.id, mode, applied: true })
  }

  // --- Helpers ------------------------------------------------------------------

  private tab(sessionId: string): Tab {
    let tab = this.tabs.get(sessionId)
    if (!tab) {
      tab = { id: sessionId, title: '', status: 'idle', ...this.settings.starting, mode: this.startingMode() }
      this.tabs.set(sessionId, tab)
      this.options.post(this.sessionsMessage())
    }
    return tab
  }

  private setStatus(tab: Tab, status: Tab['status']): void {
    if (tab.status === status) return
    tab.status = status
    this.stats.noteStatus(tab.id, status === 'running')
    this.options.post({ type: 'status', sessionId: tab.id, state: status })
    // The turn is over, whichever way it ended: what was queued behind it goes now.
    if (status === 'idle') this.runQueued(tab)
  }

  private preferencesMessage(): Record<string, unknown> {
    const v = this.settings.value
    const starting = this.settings.starting
    return {
      model: v.model,
      effort: v.effort,
      mode: this.startingMode(),
      newTabModel: v.newTabModel,
      newTabEffort: v.newTabEffort,
      startingModel: starting.model,
      startingEffort: starting.effort,
      ...(v.composerLayout !== undefined ? { composerLayout: v.composerLayout } : {}),
      ...(v.pasteCollapse !== undefined ? { pasteCollapse: v.pasteCollapse } : {}),
      ...(v.sendKey !== undefined ? { sendKey: v.sendKey } : {}),
      ...(v.calmVivid !== undefined ? { calmVivid: v.calmVivid } : {}),
      ...(v.hiddenIndicators !== undefined ? { hiddenIndicators: v.hiddenIndicators } : {}),
      language: v.language ?? '',
      ideLanguage: this.ideLanguage(),
      ...(v.restoreTabs !== undefined ? { restoreTabs: v.restoreTabs } : {}),
      ...(v.shareEditor !== undefined ? { shareEditor: v.shareEditor } : {}),
      ...(v.spellcheck !== undefined ? { spellcheck: v.spellcheck } : {}),
    }
  }

  private themeMessage(): Message {
    return { type: 'theme', theme: this.settings.value.theme ?? '', ideDark: this.options.editor?.isDark() ?? true }
  }

  private typographyMessage(): Message {
    return {
      type: 'typography',
      monoFamily: this.options.editor?.monoFamily() ?? '',
      uiFamily: '',
      lineHeight: 0,
      ...(this.settings.value.textSize !== undefined ? { textSize: this.settings.value.textSize } : {}),
    }
  }

  private ideLanguage(): string {
    return (this.options.editor?.language() ?? 'en').split('-')[0] ?? 'en'
  }

  private sessionsMessage(): Message {
    this.saveTabs()
    return {
      type: 'sessions',
      sessions: [...this.tabs.values()].map((tab) => ({
        id: tab.id,
        title: tab.title,
        titleSource: tab.title ? 'heuristic' : 'default',
        kind: tab.parentId ? 'branch' : 'main',
        ...(tab.parentId ? { parentId: tab.parentId } : {}),
        groupId: tab.groupId ?? tab.id,
        depth: tab.depth ?? 0,
        ...(tab.quote ? { quote: tab.quote } : {}),
        status: tab.status,
        awaitsYou: false,
      })),
    }
  }

  /** `claude auth status --json`, which tells whether the CLI is installed and signed in. */
  private authStatus(): Promise<{ installed: boolean; loggedIn: boolean; email?: string; executablePath?: string }> {
    return new Promise((resolve) => {
      execFile(
        this.executable,
        ['auth', 'status', '--json'],
        { timeout: 15_000, cwd: this.options.cwd, shell: process.platform === 'win32' },
        (error, stdout) => {
          const executablePath = this.executable !== 'claude' ? { executablePath: this.executable } : {}
          if (error && (error as NodeJS.ErrnoException).code === 'ENOENT') {
            resolve({ installed: false, loggedIn: false, ...executablePath })
            return
          }
          try {
            const status = JSON.parse(stdout) as { loggedIn?: boolean; email?: string }
            resolve({ installed: true, loggedIn: Boolean(status.loggedIn), email: status.email, ...executablePath })
          } catch {
            resolve({ installed: true, loggedIn: false, ...executablePath })
          }
        },
      )
    })
  }
}
