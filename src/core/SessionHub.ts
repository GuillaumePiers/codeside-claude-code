import { execFile } from 'node:child_process'
import { parseUsage } from './Usage'
import { AlertThrottle, SOUND_FILES } from './Sounds'
import * as path from 'node:path'
import { ClaudeProcess } from './ClaudeProcess'
import { claudeHome, conversationFiles, listConversations, readPage, transcriptFile } from './History'
import { scanCommands } from './Commands'
import { Plugins } from './Plugins'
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

export interface SavedTabs {
  tabs: { id: string; title: string; conversationId?: string; model: string; effort: string; mode: string }[]
  activeTab: string
  drafts: Record<string, unknown>
}

interface Tab {
  id: string
  title: string
  conversationId?: string
  process?: ClaudeProcess
  status: 'idle' | 'running'
  model: string
  effort: string
  mode: string
}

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
      tabs: [...this.tabs.values()].map(({ id, title, conversationId, model, effort, mode }) => ({
        id,
        title,
        conversationId,
        model,
        effort,
        mode,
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
        this.tab(sessionId).title = str(message.title)
        this.options.post(this.sessionsMessage())
        return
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
        return
      case 'setDefaultModel':
        this.settings.update({ model: str(message.model) })
        return
      case 'setDefaultEffort':
        this.settings.update({ effort: str(message.effort) })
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
      const file = tab.conversationId ? transcriptFile(this.options.cwd, tab.conversationId) : undefined
      if (!file) continue
      const page = readPage(file)
      this.options.post([
        { type: 'conversation', sessionId, conversationId: tab.conversationId },
        ...(tab.model ? [{ type: 'model', sessionId, model: tab.model, applied: true, born: true }] : []),
        { type: 'restoreStarted', sessionId, from: 0 },
        ...page.events.map((event) => ({ type: 'agent', sessionId, event, replay: true })),
        { type: 'restoreFinished', sessionId, upTo: page.events.length },
        { type: 'replayFinished', sessionId, ...(page.cursor ? { cursor: page.cursor } : {}) },
      ])
    }
  }

  private prompt(sessionId: string, message: Message): void {
    const tab = this.tab(sessionId)
    const text = typeof message.text === 'string' ? message.text : ''
    const images = Array.isArray(message.images) ? (message.images as { mediaType: string; data: string }[]) : []
    const id = typeof message.id === 'string' ? message.id : `p-${Date.now()}`
    const uuid = typeof message.uuid === 'string' ? message.uuid : undefined

    // What the editor shows at the moment of sending travels along, unless this is a slash command:
    // that is an order to the conversation, and the terminal adds nothing to one either.
    const seen = message.editor === true && !text.trimStart().startsWith('/') ? this.options.editor?.snapshot() : undefined

    // The page draws the message from this echo, so it is sent back before the agent answers.
    this.options.post({
      type: 'promptEcho',
      sessionId,
      id,
      uuid,
      text,
      tokens: message.tokens,
      quotes: message.quotes,
      ...(seen ? { editor: descriptor(seen) } : {}),
    })
    this.options.post({ type: 'promptReceived', sessionId, id })
    this.stats.notePrompt(sessionId, text, images.length)
    this.setStatus(tab, 'running')

    // Unsaved files are written first, so the agent reads what is on screen (see editor-sync in the original).
    const saved = this.options.editor?.saveAll() ?? Promise.resolve()
    void saved
      .catch((error) => this.options.log(`could not save files before the turn: ${String(error)}`))
      .then(() => {
        const process = tab.process ?? this.start(tab)
        if (!process.sendPrompt(text, images, uuid, seen ? reminder(seen) : undefined)) {
          this.options.post({ type: 'error', sessionId, message: 'The message could not be sent to claude.' })
          this.setStatus(tab, 'idle')
        }
      })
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
      return
    }
    const previous = tab.model
    tab.model = value
    this.saveTabs()
    if (!tab.process) {
      this.options.post({ type: 'model', sessionId, model: value, applied: true })
      return
    }
    void tab.process.control('set_model', { model: value || 'default' }).then((answer) => {
      if (answer) {
        this.options.post({ type: 'model', sessionId, model: value, applied: true })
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

    if (event.type === 'system' && event.subtype === 'init' && typeof event.session_id === 'string') {
      if (tab.conversationId !== event.session_id) {
        tab.conversationId = event.session_id
        this.options.post({ type: 'conversation', sessionId: tab.id, conversationId: event.session_id })
        this.saveTabs()
      }
    }

    // Every event goes to the page untouched: it decides on its own what to draw (see feed/build.ts).
    this.options.post({ type: 'agent', sessionId: tab.id, event })
    if (event.type !== 'stream_event') this.stats.noteEvent(tab.id, event)

    if (event.type === 'result') {
      this.setStatus(tab, 'idle')
      void this.refreshTodayTokens()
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
    this.options.post({ type: 'auth', ...(await this.authStatus()) })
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
      tab = { id: sessionId, title: '', status: 'idle', ...this.settings.starting }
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
  }

  private preferencesMessage(): Record<string, unknown> {
    const v = this.settings.value
    const starting = this.settings.starting
    return {
      model: v.model,
      effort: v.effort,
      mode: v.mode,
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
        kind: 'main',
        groupId: tab.id,
        depth: 0,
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
