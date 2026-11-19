import { execFile } from 'node:child_process'
import * as path from 'node:path'
import { ClaudeProcess } from './ClaudeProcess'
import { listConversations, readPage, transcriptFile } from './History'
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
    /** Writes unsaved files to disk, so the agent reads what is on screen. */
    saveAll: () => Promise<void>
    openFile: (filePath: string, line?: number, column?: number) => void
    openExternal: (url: string) => void
    clipboardWrite: (text: string) => void
  }
}

type Message = Record<string, unknown> & { type?: string }

const str = (value: unknown): string => (typeof value === 'string' ? value : '')

interface Tab {
  id: string
  title: string
  conversationId?: string
  process?: ClaudeProcess
  status: 'idle' | 'running'
  /** A setting changed during a turn: restart the CLI on the same conversation once it ends. */
  restartAfterTurn?: boolean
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
  private readonly settings: Settings

  constructor(private readonly options: HubOptions) {
    this.settings = new Settings(options.store)
  }

  /** The open file or the selection changed: the chip next to the input field follows. */
  editorChanged(): void {
    const snapshot = this.options.editor?.snapshot()
    this.options.post({ type: 'editorContext', ...(snapshot ? { context: descriptor(snapshot) } : {}) })
  }

  /** "Send to CC Panel" from the editor: a reference to the selection goes into the input field. */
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
        this.options.post({ type: 'history', conversations: this.history() })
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
      // Pointer shape and usage counters only matter to the JetBrains browser; nothing to do here.
      case 'cursor':
      case 'stat':
      case 'sound':
        return
      case 'trace':
        this.options.log(`page: ${String(message.message)}`)
        return
      default:
        this.options.log(`not handled yet: ${JSON.stringify(message).slice(0, 300)}`)
    }
  }

  dispose(): void {
    for (const tab of this.tabs.values()) tab.process?.kill()
    this.tabs.clear()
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
    ])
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
   * Model, effort or mode changed for one tab. The new value takes effect when the CLI is next started
   * for it; a running process is restarted on the same conversation once its turn is over.
   * (The original applied some of these live through slash commands; that comes later.)
   */
  private change(sessionId: string, key: 'mode' | 'model' | 'effort', value: string): void {
    const tab = this.tab(sessionId)
    // The mode can be switched on a live process, without losing anything.
    if (key === 'mode') {
      this.applyMode(tab, value)
      return
    }
    tab[key] = value
    if (tab.process && tab.status === 'idle') {
      tab.process.kill()
      tab.process = undefined
    } else if (tab.process) {
      tab.restartAfterTurn = true
    }
    if (key === 'effort') this.options.post({ type: 'effort', sessionId, effort: value })
    else this.options.post({ type: key, sessionId, [key]: value, applied: true })
  }

  private close(sessionId: string): void {
    this.tabs.get(sessionId)?.process?.kill()
    this.tabs.delete(sessionId)
    this.options.post(this.sessionsMessage())
  }

  // --- The CLI answers ----------------------------------------------------------

  private start(tab: Tab): ClaudeProcess {
    this.options.log(`starting claude for ${tab.id}`)
    const process = new ClaudeProcess({
      executable: this.options.executable,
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
    if (event.type === 'control_response') return

    if (event.type === 'system' && event.subtype === 'init' && typeof event.session_id === 'string') {
      if (tab.conversationId !== event.session_id) {
        tab.conversationId = event.session_id
        this.options.post({ type: 'conversation', sessionId: tab.id, conversationId: event.session_id })
      }
    }

    // Every event goes to the page untouched: it decides on its own what to draw (see feed/build.ts).
    this.options.post({ type: 'agent', sessionId: tab.id, event })

    if (event.type === 'result') {
      this.setStatus(tab, 'idle')
      if (tab.restartAfterTurn) {
        tab.restartAfterTurn = false
        tab.process?.kill()
        tab.process = undefined
      }
    }
  }

  // --- History --------------------------------------------------------------------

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
    const page = readPage(file)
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
  private authStatus(): Promise<{ installed: boolean; loggedIn: boolean; email?: string }> {
    return new Promise((resolve) => {
      execFile(
        this.options.executable,
        ['auth', 'status', '--json'],
        { timeout: 15_000, cwd: this.options.cwd, shell: process.platform === 'win32' },
        (error, stdout) => {
          if (error && (error as NodeJS.ErrnoException).code === 'ENOENT') {
            resolve({ installed: false, loggedIn: false })
            return
          }
          try {
            const status = JSON.parse(stdout) as { loggedIn?: boolean; email?: string }
            resolve({ installed: true, loggedIn: Boolean(status.loggedIn), email: status.email })
          } catch {
            resolve({ installed: true, loggedIn: false })
          }
        },
      )
    })
  }
}
