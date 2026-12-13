import { execFile } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { parseUsage } from './Usage'
import { AlertThrottle, SOUND_FILES } from './Sounds'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { ClaudeProcess } from './ClaudeProcess'
import { claudeHome, conversationFiles, listConversations, projectDirectories, readPage, slugFor, transcriptFile } from './History'
import { scanCommands } from './Commands'
import { Plugins } from './Plugins'
import { FORK_WHOLE, type ForkOrigin, inheritedUuids, resolveFork, seamEvent } from './Fork'
import { type QueueEntry, SessionQueue } from './Queue'
import { runShell } from './Shell'
import { ALLOW_BYPASS_FLAG, PROMPT_SUGGESTIONS_FLAG, runCli, supportsFlag } from './CliHelp'
import { type Entry as ConfigEntry, commandFor, parseCatalog, settingsOf } from './ClaudeConfig'
import { BUILT_IN_INSTRUCTIONS, improvePrompt } from './Improver'
import { agentTranscript } from './Agents'
import { DebugTrail, debugReport } from './Feedback'
import { ScenarioDesk } from './scenarios/ScenarioDesk'
import { ScenarioStore } from './scenarios/ScenarioStore'
import { QueueStore } from './scenarios/QueueStore'
import { RunStore } from './scenarios/RunStore'
import { ScheduleStore } from './scenarios/ScheduleStore'
import { ScenarioConversations } from './scenarios/ScenarioConversations'
import { type CarryOnReason, CarryOns, carryOnWords, forAgent, helpersAtWork, isDue, isLimitRefusal, limitAcross, limitWait, rateLimitOf } from './CarryOns'
import { Accounts, authStatus as cliAuthStatus } from './accounts/Accounts'
import { AccountDesk } from './accounts/AccountDesk'
import { AccountUsage } from './accounts/AccountUsage'
import { isPending } from './accounts/AccountRegistry'
import { AddedCommands, ModStates, changedCommands, clearedState, isModQuestion, modKindOf, modQuestionEvent, modSlotOf } from './Mods'
import { SearchIndex, transcriptsOf } from './search/SearchIndex'
import { snippetAround, type Hit } from './search/TextIndex'
import { AiRuns } from './search/AiRuns'
import { aiSearch } from './search/AiSearch'
import { type PanelKeyName, panelKeysMessage } from './PanelKeys'
import {
  SETTING_SOURCES_FLAG,
  bypassAllowedBySettings,
  defaultMode,
  fileCheckpointing,
  normalizeSources,
  promptSuggestions,
  repositoryOverrides,
} from './ClaudeSettings'
import { listProjectFiles } from './Files'
import { applyToFile, beforeTurn, requestsOf } from './ChangeRevert'
import { type ClosedChat, ClosedTabs, chatKey, panelKey } from './ClosedTabs'
import { Pictures, dataUrlOfFile, pictureInTranscript, saveDownload } from './Pictures'
import { type Code, codeOf, codeOfError, detailOf, forPreview, isUuid, refusalOf, refusalOfError, waitsOnUnread } from './Rewind'
import { StatsCollector } from './stats/StatsCollector'
import { StatsLedger } from './stats/StatsLedger'
import { TranscriptTokens, millions } from './stats/TranscriptTokens'
import { type EditorSnapshot, descriptor, reminder } from './EditorContext'
import { Settings, type SettingsStore } from './Settings'
import { kindOfPath } from '../../webview/src/feed/reference'
import { type Problem, problemsText } from './Problems'
import { terminalBlock } from './TerminalText'
import { type SleepFacts, dueToSleep, sleepMinutes } from './IdleSleep'
import { type Snapshot, footprint, takeSnapshot } from './TurnFootprint'
import { Footprints, isPrompt, turnsHeld } from './Footprints'
import { projectKey } from './scenarios/RunStore'
import { type RunFacts, type StatusSummary, type TabFacts, statusSummary } from './StatusSummary'
import { ownSize, textSizes } from './Typography'
import { shellWord } from '../../webview/src/shellWords'
import { notices } from './Notices'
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
  /** The panel's keys as VSCode binds them, by command, for the cheat sheet and the hints. */
  panelKeys?: Partial<Record<PanelKeyName, string[]>>
  /** Where pasted files and pictures opened from a chip are kept; the system's temp folder when absent. */
  picturesDir?: string
  /** The editor's name, shown under a shared picture of the statistics. */
  ideName?: string
  /** The editor's version, for the debug report. */
  ideVersion?: string
  /** Where the search keeps its copy of each project's words (a folder per project inside); memory only when absent. */
  searchDir?: string
  /** How long after the start the search index is first built, in the background. */
  searchWarmUpMs?: number
  /** Where the Claude accounts' registry and credential drawers live; `~/.codeside` when absent. */
  accountsDir?: string
  /** How often the scheduled hours and the scenario queue are looked at (tests shorten it). */
  scenarioClockMs?: number
  /** How often and how long a sign-in in a terminal is waited for (tests shorten them). */
  accountPollMs?: number
  accountWaitMs?: number
  /** How long a turn stopped for an account change may take to end before its process is taken down. */
  accountMoveDeadlineMs?: number
  /** The least time between two usage questions about one account (tests shorten it). */
  accountUsageGapMs?: number
  /**
   * Where this project's open tabs and drafts are kept between restarts (VSCode's workspaceState), so
   * they come back when the project is opened again.
   */
  tabStore?: { get(): SavedTabs | undefined; set(value: SavedTabs): void }
  /** What only the editor can do. Optional so the hub runs without VSCode in tests. */
  editor?: {
    /** Whether the editor's colour theme is dark, for the panel's "as in the editor" theme. */
    isDark: () => boolean
    /** Which side of the window the panel stands on - where the page draws its edge towards the editor. */
    dockSide?: () => 'left' | 'right' | 'bottom'
    /** The editor's display language, e.g. 'fr'. */
    language: () => string
    /** The editor's code font, used for code in the panel. */
    monoFamily: () => string
    /** The editor's font size, which the panel follows until it is given a size of its own. */
    fontSize?: () => unknown
    /** What the editor shows right now, or undefined when no file the agent can read is open. */
    snapshot: () => EditorSnapshot | undefined
    /** Runs a command in a terminal the person can see, with [env] added; resolves when that terminal is closed. */
    runInTerminal: (name: string, command: string, args: string[], env?: Record<string, string>) => Promise<void>
    /** Remembers the path to the CLI given by hand (the codeside.claudePath setting). */
    setExecutablePath: (path: string) => Promise<void>
    /** Moves files or folders to the system trash. */
    trash: (paths: string[]) => Promise<void>
    /** Writes unsaved files to disk, so the agent reads what is on screen. */
    saveAll: () => Promise<void>
    /** The system clipboard's text. */
    clipboardRead?: () => Promise<string>
    /** A short notice in the editor's own corner. */
    notify?: (text: string) => void
    /** The keyboard shortcuts editor, filtered down to the panel's own keys. */
    openKeymap?: () => void
    /** Lines and columns from 1; with an end, the range is selected. */
    openFile: (filePath: string, line?: number, column?: number, endLine?: number, endColumn?: number) => void
    /** The editor's open dialog, files and folders, several at once; the paths chosen, none when cancelled. */
    pickPaths?: () => Promise<string[]>
    /** VSCode's diff: [before] on the left, the file itself on the right - or nothing, for a file that is gone. */
    openDiff?: (filePath: string, before: string, exists: boolean) => void
    /** The line in VSCode's status bar, said when it changes; undefined hides it (see StatusSummary.ts). */
    statusSummary?: (summary: StatusSummary | undefined) => void
    /** `codeside.idleSleepMinutes`: how long an idle tab keeps its process; 0 for always (see IdleSleep.ts). */
    idleSleepMinutes?: () => unknown
    openExternal: (url: string) => void
    clipboardWrite: (text: string) => void
    /** Whether the person is not looking at the panel: VSCode's window is not in front or the panel is hidden. */
    isAway: () => boolean
    /** Plays one of the panel's sound files (see Sounds.ts) at a volume from 0 to 100. */
    playSound: (file: string, volume: number) => void
  }
}

type Message = Record<string, unknown> & { type?: string }

/** Beyond this a file is not read to look a line up in. */
const FIND_MAX_BYTES = 5_000_000

/** The 1-based line [text] starts on in [file]; undefined when it is not there or the file cannot be read. */
const lineOf = (file: string, text: string): number | undefined => {
  const wanted = text.trim()
  if (!wanted) return undefined
  try {
    const stat = fs.statSync(file)
    if (!stat.isFile() || stat.size > FIND_MAX_BYTES) return undefined
    const content = fs.readFileSync(file, 'utf8')
    const at = content.indexOf(wanted)
    return at < 0 ? undefined : content.slice(0, at).split('\n').length
  } catch {
    return undefined
  }
}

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
  /** The tabs that can be opened again (see ClosedTabs.ts). */
  closed?: ClosedChat[]
}

/** A rewind refused by the CLI with a message still unread in the turn is tried again after the turn is stopped. */
const CUT_ATTEMPTS = 3
const CUT_RETRY_MS = 500
const REWIND_TIMEOUT_MS = 30_000

interface Tab extends TabState {
  process?: ClaudeProcess
  status: 'idle' | 'running'
  /** The Claude account its process runs on, fixed when the process starts ('' is the CLI's own sign-in). */
  account?: string
}

/** How long a side question (`/btw`) is waited for: a call to the model over the whole conversation. */
const SIDE_QUESTION_TIMEOUT_MS = 660_000
/** The earlier exchanges of a `/btw` thread passed on, and how long each may be. */
const SIDE_HISTORY_KEPT = 10
const SIDE_TEXT_LIMIT = 20_000

/** What a tab keeps between restarts, out of the live tab. */
const stateOf = ({ id, title, conversationId, model, effort, mode, parentId, groupId, depth, quote, fork, fast }: Tab): TabState => ({
  id,
  title,
  conversationId,
  model,
  effort,
  mode,
  ...(fast ? { fast } : {}),
  ...(parentId ? { parentId, groupId, depth, quote, fork } : {}),
})

/** How many hits a list is worth, and how much of a message travels with its hit. */
const SEARCH_LIMIT = 50
const SEARCH_TEXT_LIMIT = 3_000
/** Late enough not to compete with the opening of the project, early enough to be done before anybody searches. */
const SEARCH_WARM_UP_MS = 20_000
/** The same allowance the panel's Stop gives a turn before it offers to kill the process. */
const ACCOUNT_MOVE_DEADLINE_MS = 8_000
const ERROR_LIMIT = 160

/** The CLI can be verbose when it is unhappy; the strip above the results has room for one line. */
const shortError = (message: string): string => {
  const line = message.split('\n').map((l) => l.trim()).find((l) => l) ?? shellWord('searchFailedPlain')
  return line.length > ERROR_LIMIT ? `${line.slice(0, ERROR_LIMIT)}…` : line
}

const USAGE_DECLINED = { type: 'usageStats', consent: 'declined', lastSent: 0 } as const

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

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
  /** By tab, the last message on its way to the process: the next one waits for it, so they arrive in order. */
  private readonly sending = new Map<string, Promise<void>>()
  /** Launch flags the installed CLI knows, read from its --help when the page opens. */
  private flags = { settingSources: false, allowBypass: false, promptSuggestions: false }
  /** The last reading of the flags: a process waits for it, or it would start without them. */
  private flagsRead: Promise<void> = Promise.resolve()
  /** Asked once; a miss lets the next sign-in check ask again. */
  private modelsAsked = false
  private filesSentAt = 0
  private readonly closed = new ClosedTabs()
  private readonly trail = new DebugTrail()
  private readonly accounts: Accounts
  private readonly accountDesk: AccountDesk
  private readonly accountUsage: AccountUsage
  private readonly scenarios: ScenarioDesk
  /** A scenario run's conversations: left out of the history and the search. */
  private readonly scenarioConversations: ScenarioConversations
  /** What each tab's mods have standing (a status per mod, the panes they hold open) - see Mods.ts. */
  private readonly modStates = new ModStates()
  /** The commands mods registered after their process's first catalogue, for the `/` hint. */
  private readonly addedCommands = new AddedCommands()
  private searchIndexOf?: SearchIndex
  /** The model's searches under way, by request: a cancel may come before the process does. */
  private readonly aiRuns = new AiRuns<() => void>((stop) => stop())
  private readonly searchWarmUp: NodeJS.Timeout
  private cliVersion?: Promise<string>
  /** Tabs whose conversation is being cut: what is queued waits for the answer. */
  private readonly rewinding = new Set<string>()
  private readonly pictures: Pictures
  /** Claude Code's `/config` catalogue, read from the CLI once per executable. */
  private configCatalog: { executable: string; entries: ConfigEntry[] } | undefined
  private configChanging = false
  /** Tabs whose process has to be raised again once its turn ends (an MCP server added or removed). */
  private readonly restartPending = new Set<string>()
  /**
   * Tabs whose turn was stopped so they can move to the account now chosen, by tab: the process being
   * replaced, and the deadline after which it is taken down anyway.
   */
  private readonly moving = new Map<string, { process: ClaudeProcess; timer: NodeJS.Timeout }>()
  /** Tabs to raise again on their account's new drawer once their turn ends. */
  private readonly renewing = new Set<string>()
  /** Work stopped for a reason that is nobody's, carried on by the panel itself (see CarryOns.ts). */
  private readonly carryOns = new CarryOns((sessionId) => this.carryOnChanged(sessionId))
  /** When the limit that stopped a tab's work resets, as its last `rate_limit_event` said. */
  private readonly limitStops = new Map<string, number | undefined>()
  /** Background agents a tab's process holds and has not heard the end of, and when any was last heard. */
  private readonly helpers = new Map<string, { pending: Set<string>; heard: number }>()
  /** The wait each tab's screen shows, so only a change is said. */
  private readonly shownWaits = new Map<string, number | undefined>()
  private carryOnTimer?: NodeJS.Timeout
  private disposed = false
  /** The scenario runs going, as the last `scenarioLive` named them. */
  private scenarioRuns: RunFacts[] = []
  private shownStatus = 'null'
  private statusQueued = false
  private statusTimer?: NodeJS.Timeout
  private readonly options: HubOptions
  /** The last thing heard or done in each tab, for letting idle processes go. */
  private readonly lastActive = new Map<string, number>()
  private readonly sleepTimer: NodeJS.Timeout
  /** The project as each tab's turn found it, and the turn's name (see TurnFootprint.ts). */
  private readonly footprints = new Map<string, { snapshot: Snapshot; turn: string }>()
  /** A tab's events held back while its turn's footprint is measured: the result waits behind it. */
  private readonly held = new Map<string, Record<string, unknown>[]>()
  /** The footprints of past turns, played again with their conversations (see Footprints.ts). */
  private readonly footprintStore: Footprints
  private readonly footprintPrune: NodeJS.Timeout
  /** What the editor sent for the input field before the page said it was ready: given to it once it is. */
  private forField: Record<string, unknown>[] | undefined = []

  constructor(given: HubOptions) {
    // Everything the page is told may change the status bar: it is worked out again after each message.
    const options: HubOptions = {
      ...given,
      post: (message) => {
        given.post(message)
        this.statusMoved(message)
      },
    }
    this.options = options
    this.sleepTimer = setInterval(() => this.sleepIdle(), 60_000)
    this.sleepTimer.unref()
    this.settings = new Settings(options.store)
    const accountsDir = options.accountsDir ?? path.join(os.homedir(), '.codeside')
    this.footprintStore = new Footprints(path.join(accountsDir, 'footprints', projectKey(options.cwd)))
    this.footprintPrune = setTimeout(() => this.footprintStore.prune(), 20_000)
    this.footprintPrune.unref()
    const runs = new RunStore(accountsDir, options.cwd, options.log)
    this.scenarioConversations = new ScenarioConversations(accountsDir, options.cwd, () => runs.conversations())
    this.scenarios = new ScenarioDesk(new ScenarioStore(options.cwd, claudeHome(), options.log), runs, options.cwd, options.post, {
      conversations: this.scenarioConversations,
      queue: new QueueStore(accountsDir, options.cwd, options.log),
      notify: (title, body) => options.editor?.notify?.(`${title}: ${body}`),
      language: () => this.panelLanguage(),
      schedules: new ScheduleStore(accountsDir, options.cwd, options.log),
      author: () => {
        // Billed where the scenarios themselves run: the account in use.
        const env = this.accounts.variables(this.accounts.current())
        if (!env) return { refused: shellWord('accountUnreachable') }
        return {
          executable: this.executable,
          env,
          model: this.settings.starting.model ?? '',
          effort: this.settings.starting.effort ?? '',
          settingSources: this.flags.settingSources ? this.settingSources() || undefined : undefined,
        }
      },
      clockMs: options.scenarioClockMs,
      log: options.log,
      environment: (account) => this.accounts.variables(account),
      labelOf: (account) => {
        if (!account) return this.accounts.registry.read().defaultEmail || 'the Claude Code sign-in'
        const found = this.accounts.registry.account(account)
        return found?.alias || found?.email || account
      },
      launch: async () => {
        // On the account in use, never another one instead.
        const account = this.accounts.current()
        const env = this.accounts.variables(account)
        if (!env) return { refused: 'unknown' }
        return {
          account,
          launch: {
            executable: this.executable,
            cwd: options.cwd,
            env,
            settingSources: this.flags.settingSources ? this.settingSources() || undefined : undefined,
            allowBypass: this.flags.allowBypass,
            appendPrompt: await supportsFlag(this.executable, '--append-system-prompt'),
            defaultModel: this.settings.starting.model ?? '',
            defaultEffort: this.settings.starting.effort ?? '',
          },
        }
      },
    })
    this.accounts = new Accounts({ directory: accountsDir, executable: () => this.executable, cwd: options.cwd, log: options.log })
    this.accountUsage = new AccountUsage({
      accounts: this.accounts,
      directory: accountsDir,
      executable: () => this.executable,
      cwd: options.cwd,
      post: options.post,
      log: options.log,
      gapMs: options.accountUsageGapMs,
      retryMs: options.accountUsageGapMs,
    })
    this.accountDesk = new AccountDesk({
      accounts: this.accounts,
      executable: () => this.executable,
      cwd: options.cwd,
      post: options.post,
      terminal: options.editor ? (name, command, args, env) => options.editor!.runInTerminal(name, command, args, env) : undefined,
      onCurrentChanged: () => this.accountChanged(),
      onRenewed: (id) => this.relaunchOn(id),
      usage: this.accountUsage,
      log: options.log,
      pollMs: options.accountPollMs,
      waitMs: options.accountWaitMs,
    })
    // The first build reads every transcript of the project: paid in the background, not at the first keystroke.
    this.searchWarmUp = setTimeout(() => {
      this.searchIndex()
        .refresh({ force: true })
        .catch((error: unknown) => options.log(`search: warm-up failed: ${String(error)}`))
    }, options.searchWarmUpMs ?? SEARCH_WARM_UP_MS)
    this.searchWarmUp.unref()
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
    this.pictures = new Pictures(options.picturesDir ?? path.join(os.tmpdir(), 'codeside-pasted'))
    this.restoreTabs()
  }

  /**
   * The tabs open when the project was last closed come back, drafts included - not their processes:
   * each conversation starts its CLI again on its next message, with --resume.
   */
  private restoreTabs(): void {
    const saved = this.options.tabStore?.get()
    if (!saved) return
    this.closed.load(saved.closed ?? [])
    if (this.settings.value.restoreTabs === false) return
    for (const tab of saved.tabs) {
      this.tabs.set(tab.id, { ...tab, status: 'idle' })
    }
    this.activeTab = saved.activeTab
    this.drafts = saved.drafts ?? {}
  }

  /** Written on every change, so a crash loses nothing either. */
  private saveTabs(): void {
    this.options.tabStore?.set({
      tabs: [...this.tabs.values()].map(stateOf),
      activeTab: this.activeTab,
      drafts: this.drafts,
      closed: this.closed.chats(),
    })
  }

  /** The open file or the selection changed: the chip next to the input field follows. */
  editorChanged(): void {
    const snapshot = this.options.editor?.snapshot()
    this.options.post({ type: 'editorContext', ...(snapshot ? { context: descriptor(snapshot) } : {}) })
  }

  /** "Send to Codeside" from the editor: a reference to the selection goes into the input field. */
  sendSelection(selection: Record<string, unknown>): void {
    this.toField([{ type: 'selection', ...selection }])
  }

  /**
   * Files and folders from the explorer or an editor's tab, as chips in the input field - the answer the page
   * knows from the IDE's file picker. Named from the project's root when inside it, in full otherwise.
   */
  addPaths(paths: string[]): void {
    const picked = paths.flatMap((given) => {
      const full = path.resolve(this.options.cwd, given)
      const value = this.fieldPath(full)
      try {
        return [{ type: 'picked', kind: fs.statSync(full).isDirectory() ? 'dir' : kindOfPath(value), value }]
      } catch {
        return []
      }
    })
    if (picked.length > 0) this.toField(picked)
  }

  /**
   * A link in the panel: the path as the agent wrote it, from the project or absolute. A path with nothing
   * behind it is said back to this panel (`fileMissing`); `find` places a link that carries no line.
   */
  private openFile(message: Message): void {
    const given = str(message.path)
    if (!given) return
    const full = path.resolve(this.options.cwd, given)
    if (!fs.existsSync(full)) {
      this.options.post({ type: 'fileMissing', path: given })
      return
    }
    const position = (value: unknown): number | undefined => (typeof value === 'number' && value >= 1 ? value : undefined)
    const line = position(message.line) ?? lineOf(full, str(message.find))
    this.options.editor?.openFile(full, line, position(message.column), position(message.endLine), position(message.endColumn))
  }

  /** The paperclip by the input field: the editor's dialog, each path chosen as a chip. */
  private async pickPaths(): Promise<void> {
    const pick = this.options.editor?.pickPaths
    if (!pick) return
    try {
      this.addPaths(await pick())
    } catch (error) {
      this.options.log(`the file dialog failed: ${String(error)}`)
    }
  }

  /**
   * "Fix with Codeside": the problems VSCode reports in a file, put in the input field to be read before sending -
   * the lines they stand on as a chip for one, the file for several, then what they say.
   */
  sendProblems(file: string, problems: Problem[]): void {
    if (problems.length === 0) return
    const value = this.fieldPath(path.resolve(this.options.cwd, file))
    const [one] = problems
    const chip =
      problems.length === 1 && one
        ? { type: 'selection', path: value, startLine: one.line, startColumn: 1, endLine: Math.max(one.endLine, one.line), endColumn: 1, wholeLines: true }
        : { type: 'picked', kind: 'file', value }
    this.toField([chip, { type: 'fieldText', text: problemsText(problems, this.panelLanguage()) }])
  }

  /** A terminal's selection, as a code block in the input field. */
  sendTerminalText(selection: string): void {
    const text = terminalBlock(selection, this.panelLanguage())
    if (text) this.toField([{ type: 'fieldText', text }])
  }

  /** A path as the input field names it: from the project's root when inside it, in full otherwise. */
  private fieldPath(full: string): string {
    const inside = path.relative(this.options.cwd, full)
    return inside && !inside.startsWith('..') && !path.isAbsolute(inside) ? inside : full
  }

  private toField(messages: Record<string, unknown>[]): void {
    if (this.forField) this.forField.push(...messages)
    else this.options.post(messages.length === 1 ? messages[0] : messages)
  }

  /** The editor's theme changed: the panel follows it unless a theme was chosen in its settings. */
  themeChanged(): void {
    this.options.post(this.themeMessage())
  }

  /** The editor's font changed: the panel follows its size unless it has one of its own. */
  fontChanged(): void {
    this.options.post(this.typographyMessage())
  }

  /** The panel was moved to another side, or the side it is taken to stand on was changed in the settings. */
  dockChanged(): void {
    const side = this.options.editor?.dockSide?.()
    if (side) this.options.post({ type: 'dockAnchor', anchor: side })
  }

  handle(message: Message): void {
    const sessionId = str(message.sessionId)
    if (this.accountDesk.handle(message)) return
    if (this.scenarios.handle(message)) return
    switch (message.type) {
      case 'ready':
        void this.attach()
        return
      case 'pick':
        void this.pickPaths()
        return
      case 'dropped':
        this.addPaths(Array.isArray(message.paths) ? message.paths.filter((one): one is string => typeof one === 'string' && one !== '') : [])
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
        // Stop means "not now": nothing is carried on into the tab by itself.
        this.carryOns.cancel(sessionId)
        this.tabs.get(sessionId)?.process?.interrupt()
        return
      case 'cancelCarryOn':
        this.carryOns.cancel(sessionId)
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
        this.settings.update({ textSize: ownSize(message.size) })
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
        this.openFile(message)
        return
      // Codeside never sends a usage report: the answer stays "declined" whatever the page says.
      case 'setUsageStats':
        this.options.post(USAGE_DECLINED)
        return
      case 'usageStatsPreview':
        this.options.post({ type: 'usageStatsReport', text: '' })
        return
      case 'search':
        void this.find(message)
        return
      case 'searchAi':
        void this.ask(message)
        return
      case 'searchCancel':
        this.aiRuns.cancel(str(message.id))
        return
      case 'feedbackOpen':
        void this.readCliVersion()
        return
      case 'feedbackReport':
        void this.sendDebugReport(sessionId)
        return
      case 'openExternal':
        this.openExternal(str(message.url))
        return
      case 'rewindPreview':
        void this.previewRewind(sessionId, str(message.uuid))
        return
      case 'rewind':
        void this.rewind(sessionId, str(message.uuid), str(message.lastSeen), message.conversation === true, message.files === true)
        return
      case 'openDiff':
        this.openDiff(message.path, message.edits)
        return
      case 'revertChanges':
        void this.revertChanges(sessionId, str(message.id), message.files, message.restore === true)
        return
      case 'reorderGroups':
        this.reorderGroups(str(message.groupId), str(message.beforeGroupId) || undefined)
        return
      case 'reorderTabs':
        this.reorderTabs(sessionId, str(message.beforeSessionId) || undefined)
        return
      case 'reopenTab':
        this.reopenTab(Array.isArray(message.open) ? message.open.map(String) : [], str(message.key) || undefined)
        return
      case 'panelTabClosed':
        if (str(message.id)) {
          this.closed.push({ kind: 'panel', key: panelKey(str(message.id)), id: str(message.id), title: str(message.title).slice(0, 200), place: message.place, closedAt: Date.now() })
          this.options.post(this.closed.message())
        }
        return
      case 'mcpList':
        void this.mcpList(sessionId, message.ifRunning === true)
        return
      case 'mcpReconnect':
        void this.mcpReconnect(sessionId, str(message.name))
        return
      case 'mcpAuthenticate':
        void this.mcpAuthenticate(sessionId, str(message.name))
        return
      case 'mcpAdd':
      case 'mcpRemove':
        void this.mcpEdit(sessionId, message)
        return
      case 'askClaudeConfig':
        void this.sendClaudeConfig()
        return
      case 'setClaudeConfig':
        void this.setClaudeConfig(str(message.key), str(message.value))
        return
      case 'sessionInfo': {
        const conversationId = this.tabs.get(sessionId)?.conversationId
        this.options.post({ type: 'sessionInfo', sessionId, ...(conversationId ? { conversationId } : {}) })
        return
      }
      case 'improvePrompt':
        void this.improve(sessionId, message)
        return
      case 'setImproveInstructions':
        this.settings.update({ improveInstructions: str(message.text).slice(0, 20_000) })
        return
      case 'openKeymap':
        this.options.editor?.openKeymap?.()
        return
      case 'agentTranscript':
        this.options.post({
          type: 'agentTranscript',
          sessionId,
          agentId: str(message.agentId),
          ...agentTranscript(this.options.cwd, this.tabs.get(sessionId)?.conversationId, str(message.agentId)),
        })
        return
      case 'stopTask':
        void this.stopTask(sessionId, str(message.taskId))
        return
      case 'clipboardRead':
        void this.clipboardRead(str(message.id))
        return
      case 'savePastedFile': {
        const file = this.pictures.savePasted(str(message.name), str(message.mediaType), str(message.data))
        if (file) this.options.post({ type: 'pastedFile', id: str(message.id), path: file })
        return
      }
      case 'previewImage':
        this.previewImage(str(message.id), message.place)
        return
      case 'openPicture':
        this.openPicture(str(message.id), message.place)
        return
      case 'saveImage':
        this.saveImage(str(message.name), str(message.data))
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

  /** One of the panel's keys pressed in VSCode (see the codeside.* commands): the page knows what it means. */
  panelKey(command: PanelKeyName): void {
    this.options.post({ type: 'panelKey', command })
  }

  dispose(): void {
    this.disposed = true
    clearTimeout(this.searchWarmUp)
    this.accountDesk.dispose()
    this.accountUsage.dispose()
    this.scenarios.dispose()
    for (const move of this.moving.values()) clearTimeout(move.timer)
    this.moving.clear()
    if (this.carryOnTimer) clearTimeout(this.carryOnTimer)
    clearTimeout(this.statusTimer)
    clearInterval(this.sleepTimer)
    clearTimeout(this.footprintPrune)
    this.aiRuns.stopAll()
    for (const tab of this.tabs.values()) tab.process?.kill()
    this.tabs.clear()
    this.stats.dispose()
    this.ledger.dispose()
  }

  // --- The page asks ------------------------------------------------------------

  private async attach(): Promise<void> {
    const flags = this.readFlags()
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
        improve: { instructions: this.settings.value.improveInstructions ?? '', builtIn: BUILT_IN_INSTRUCTIONS },
      },
      { type: 'auth', ...auth },
      USAGE_DECLINED,
      this.themeMessage(),
      this.typographyMessage(),
      { type: 'locale', language: this.settings.value.language ?? '', ideLanguage: this.ideLanguage() },
      ...(this.options.editor ? [{ type: 'editorContext', ...(this.options.editor.snapshot() ? { context: descriptor(this.options.editor.snapshot()!) } : {}) }] : []),
      ...(this.settings.value.customModels ? [{ type: 'customModels', models: this.settings.value.customModels }] : []),
      this.sessionsMessage(),
      { type: 'activeTab', sessionId: this.activeTab },
      { type: 'drafts', drafts: this.drafts },
      this.closed.message(),
      ...(this.options.panelKeys ? [panelKeysMessage(this.options.panelKeys, process.platform === 'darwin')] : []),
      ...[...this.tabs.values()].map((tab) => ({ type: 'sessionTitle', sessionId: tab.id, title: tab.title })),
    ])
    this.replayTabs()
    // The page starts every tab at rest: a turn still going is joined, not restarted.
    for (const tab of this.tabs.values()) if (tab.status === 'running') this.options.post({ type: 'status', sessionId: tab.id, state: 'running' })
    const cards = this.waitingCards()
    if (cards.length > 0) this.options.post(cards)
    const waiting = this.forField ?? []
    this.forField = undefined
    if (waiting.length > 0) this.options.post(waiting)
    for (const tab of this.tabs.values()) for (const event of this.modStates.of(tab.id)) this.options.post({ type: 'agent', sessionId: tab.id, event })
    if (Object.keys(this.addedCommands.all()).length > 0) this.sendAddedCommands()
    this.dockChanged()
    this.accountDesk.sendList(false)
    this.shownWaits.clear()
    for (const tab of this.tabs.values()) this.carryOnChanged(tab.id)
    this.sendCommandHints()
    void this.sendProject()
    this.options.post(this.newTabDefaults())
    for (const tab of this.tabs.values()) if (tab.fast) this.options.post({ type: 'fastMode', sessionId: tab.id, on: true })
    void this.sendFiles(true)
    void flags.then(() => this.sendModeAvailability())
    if (auth.loggedIn) void this.refreshModels()
  }

  // --- Search ------------------------------------------------------------------

  private searchIndex(): SearchIndex {
    this.searchIndexOf ??= new SearchIndex(
      this.options.searchDir ? path.join(this.options.searchDir, slugFor(this.options.cwd)) : undefined,
      () => {
        const hidden = this.scenarioConversations.all()
        return transcriptsOf(this.options.cwd).filter((file) => !hidden.has(path.basename(file, '.jsonl')))
      },
      this.options.log,
    )
    return this.searchIndexOf
  }

  /** A typed search, in the tab's conversation or the whole project; both scopes are counted either way. */
  private async find(message: Message): Promise<void> {
    const id = str(message.id)
    if (!id) return
    const onlyThatChat = str(message.scope) === 'chat'
    const conversation = this.tabs.get(str(message.sessionId))?.conversationId
    const index = this.searchIndex()
    try {
      await index.refresh()
      const found = index.search(str(message.query), {
        conversation,
        onlyThatChat,
        limit: SEARCH_LIMIT,
        matchCase: message.matchCase === true,
        wholeWords: message.wholeWords === true,
      })
      this.options.post({
        type: 'searchResults',
        id,
        hits: found.hits.map((hit) => this.hitMessage(index, hit)),
        terms: found.terms,
        counts: { chat: found.chatTotal, project: found.total, conversations: found.conversations },
        total: onlyThatChat ? found.chatTotal : found.total,
      })
    } catch (error) {
      this.options.log(`search failed: ${String(error)}`)
      this.options.post({ type: 'searchResults', id, hits: [], terms: [], error: shellWord('searchFailed', error instanceof Error ? error.message : String(error)) })
    }
  }

  /** A described search: a model reads the conversations as text and names the messages it means. */
  private async ask(message: Message): Promise<void> {
    const id = str(message.id)
    if (!id) return
    const runs = this.aiRuns
    runs.asked(id)
    const failed = (error: string): void =>
      this.options.post({ type: 'searchResults', id, hits: [], terms: [], error: shortError(error) })
    const index = this.searchIndex()
    let corpus: string
    try {
      await index.refresh({ force: true })
      corpus = index.corpus()
    } catch (error) {
      this.options.log(`search: the corpus could not be written: ${String(error)}`)
      if (!runs.finished(id)) failed(shellWord('searchCorpusFailed'))
      return
    }
    // Taken back while the corpus was being written: never started, never paid for.
    if (runs.isCancelled(id)) {
      runs.finished(id)
      return
    }
    const env = this.accounts.variables(this.accounts.current())
    if (!env) {
      if (!runs.finished(id)) failed('The Claude account in use cannot be reached.')
      return
    }
    await aiSearch({
      executable: this.executable,
      corpus,
      query: str(message.query),
      settingSources: this.flags.settingSources ? this.settingSources() || undefined : undefined,
      env,
      onStarted: (stop) => runs.started(id, stop),
      onStep: (step) => {
        if (runs.isCancelled(id)) return
        // A conversation is named by its title: its id tells nobody anything.
        const subject = step.kind === 'read' ? index.titleOf(step.subject) : step.subject
        this.options.post({ type: 'searchProgress', id, kind: step.kind, subject })
      },
      onError: (error) => {
        if (!runs.finished(id)) failed(error)
      },
      onResult: (picked) => {
        if (runs.finished(id)) return
        // The model names a message, the index says what it is: one it cannot find was invented.
        const hits = picked.flatMap((hit) => {
          const found = index.lookup(hit.conversation, hit.uuid)
          if (!found) return []
          const { snippet, spans } = snippetAround(found.text, new Map())
          return [this.hitMessage(index, { message: found, score: 0, snippet, spans }, hit.reason)]
        })
        this.options.post({ type: 'searchResults', id, hits, terms: [], total: hits.length })
      },
    })
  }

  private hitMessage(index: SearchIndex, hit: Hit, reason?: string): Message {
    const { message } = hit
    const titleSource = index.titleSourceOf(message.conversation)
    return {
      conversationId: message.conversation,
      uuid: message.uuid,
      speaker: message.speaker,
      at: message.at,
      title: index.titleOf(message.conversation),
      named: titleSource !== 'heuristic',
      titleSource,
      messages: index.messagesIn(message.conversation),
      snippet: hit.snippet,
      spans: hit.spans,
      text: message.text.slice(0, SEARCH_TEXT_LIMIT),
      truncated: message.text.length > SEARCH_TEXT_LIMIT,
      length: message.text.length,
      ...(reason ? { reason } : {}),
    }
  }

  // --- Feedback ------------------------------------------------------------------

  private readCliVersion(): Promise<string> {
    if (this.cliVersion) return this.cliVersion
    const version: Promise<string> = runCli(this.executable, ['--version'], this.options.cwd, '', 10_000).then((run) => {
      if (!run.ok && this.cliVersion === version) this.cliVersion = undefined
      return run.ok ? run.stdout.trim() : ''
    })
    this.cliVersion = version
    return version
  }

  private async sendDebugReport(sessionId: string): Promise<void> {
    const tab = this.tabs.get(sessionId)
    const editor = [this.options.ideName, this.options.ideVersion].filter(Boolean).join(' ')
    const text = debugReport({
      extensionVersion: this.options.version,
      editor,
      cliVersion: await this.readCliVersion(),
      generatedAt: new Date(),
      tab: tab
        ? {
            id: tab.id,
            conversationId: tab.conversationId,
            model: tab.model,
            effort: tab.effort,
            mode: tab.mode,
            fast: tab.fast,
            forked: tab.fork !== undefined,
            status: tab.status,
            processAlive: tab.process !== undefined,
            queued: this.queue.of(sessionId).length,
          }
        : undefined,
      trail: this.trail.lines(sessionId),
    })
    this.options.post({ type: 'feedbackLog', text })
  }

  // --- What the panel needs to know about the CLI and the project -------------------

  private settingSources(): string {
    return normalizeSources(this.options.projectStore?.get()?.settingSources ?? '')
  }

  /** The mode a tab starts in: the one chosen for new tabs, otherwise the settings' `defaultMode`. */
  private startingMode(): string {
    return this.settings.value.mode || defaultMode(this.options.cwd, this.settingSources())
  }

  private readFlags(): Promise<void> {
    const executable = this.executable
    const read = Promise.all([
      supportsFlag(executable, SETTING_SOURCES_FLAG),
      supportsFlag(executable, ALLOW_BYPASS_FLAG),
      supportsFlag(executable, PROMPT_SUGGESTIONS_FLAG),
    ]).then(([settingSources, allowBypass, promptSuggestions]) => {
      if (executable === this.executable) this.flags = { settingSources, allowBypass, promptSuggestions }
    })
    this.flagsRead = read
    return read
  }

  /** The tab's process, raised once the flags are known; none for a tab closed meanwhile. */
  private async processFor(tab: Tab): Promise<ClaudeProcess | undefined> {
    if (!this.isOpen(tab)) return undefined
    if (tab.process) return tab.process
    await this.flagsRead
    if (!this.isOpen(tab)) return undefined
    return tab.process ?? this.start(tab)
  }

  private isOpen(tab: Tab): boolean {
    return !this.disposed && this.tabs.get(tab.id) === tab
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
    const account = this.accounts.current()
    const live = [...this.tabs.values()].find((tab) => tab.process && tab.account === account)?.process
    let answer: Record<string, unknown> | undefined
    if (live) {
      answer = await live.control('list_models')
    } else {
      const variables = this.accounts.variables(account)
      if (!variables) {
        this.modelsAsked = false
        return
      }
      const ping = new ClaudeProcess({
        executable: this.executable,
        cwd: this.options.cwd,
        ping: true,
        env: variables,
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
      account,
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
      const played = this.footprintStore.withFootprints(page.events)
      const events = tab.fork ? withSeam(played, tab.fork) : played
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
    // "In a new tab" with the code too: the parent's files go back to before the message.
    if (message.code === true && isUuid(message.before)) void this.rewind(parentId, message.before, '', false, true, true)
  }

  /** What a fork not yet started inherits, played into its feed, and the seam under it. */
  private replayFork(tab: Tab): void {
    const fork = tab.fork
    if (!fork) return
    const file = transcriptFile(this.options.cwd, fork.source)
    const kept = file ? inheritedUuids(file, fork.at) : new Set<string>()
    const inherited = file ? readPage(file, undefined, Number.MAX_SAFE_INTEGER).events.filter((event) => kept.has(str(event.uuid))) : []
    const events = [...this.footprintStore.withFootprints(inherited.slice(-200)), seamEvent(fork)]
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
  private deliver(tab: Tab, entry: QueueEntry & { uuid?: string }, auto?: CarryOnReason): void {
    const sessionId = tab.id
    // Somebody spoke: whatever the panel meant to say by itself is not owed any more.
    if (!auto) this.carryOns.drop(sessionId)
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
      ...(auto ? { auto } : {}),
    })
    if (!auto) {
      this.options.post({ type: 'promptReceived', sessionId, id: entry.id })
      this.stats.notePrompt(sessionId, entry.text, entry.images.length)
    }
    this.setStatus(tab, 'running')

    // Unsaved files are written first, so the agent reads what is on screen (see editor-sync in the original).
    const sent = (this.sending.get(sessionId) ?? Promise.resolve())
      .then(() => this.options.editor?.saveAll())
      .catch((error) => this.options.log(`could not save files before the turn: ${String(error)}`))
      // The project as the turn finds it, before the agent can touch it; a message said into a turn keeps the turn's.
      .then(() => (steering ? undefined : this.photograph(tab, uuid)))
      .then(() => this.processFor(tab))
      .then((process) => {
        if (!this.isOpen(tab)) return
        if (!process) {
          this.setStatus(tab, 'idle')
          return
        }
        if (!process.sendPrompt(entry.text, entry.images, uuid, entry.context)) {
          this.options.post({ type: 'error', sessionId, message: shellWord('sendFailed') })
          this.setStatus(tab, 'idle')
        }
      })
      .catch((error) => this.options.log(`could not send the message: ${String(error)}`))
    this.sending.set(sessionId, sent)
    void sent.then(() => {
      if (this.sending.get(sessionId) === sent) this.sending.delete(sessionId)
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
    if (tab.status === 'running' || !this.tabs.has(tab.id) || this.rewinding.has(tab.id)) return
    // The panel's own word goes first: the queue was written "after this work", and this is that work's end.
    const owed = this.carryOns.of(tab.id)
    const now = Date.now()
    if (owed && isDue(owed, now)) {
      const due = this.carryOns.take(tab.id, now)
      // Only into a conversation the tab has: a fresh one has nothing to carry on.
      if (due && !due.silent && tab.conversationId) {
        this.deliver(tab, { id: randomUUID(), text: forAgent(due.reason, carryOnWords(due, this.panelLanguage())), images: [] }, due.reason)
        return
      }
    } else if (owed?.reason === 'limit') {
      // The queue would meet the same refusal: it waits for the reset too.
      return
    }
    const next = this.queue.take(tab.id)
    if (!next) return
    this.options.post(this.queue.message(tab.id))
    this.deliver(tab, next)
  }

  // --- MCP servers ------------------------------------------------------------------

  /** Later, unless the hub has gone meanwhile. */
  /** Only web links: the system would hand anything else (`file:`, an app's scheme) to whatever program claims it. */
  private openExternal(url: string): void {
    let scheme = ''
    try {
      scheme = new URL(url).protocol
    } catch {
      // Not a URL at all.
    }
    if (scheme === 'http:' || scheme === 'https:') this.options.editor?.openExternal(url)
    else this.options.log(`refused to open ${scheme || 'unreadable'} link`)
  }

  private later(ms: number, work: () => void): void {
    const timer = setTimeout(() => {
      if (!this.disposed) work()
    }, ms)
    timer.unref?.()
  }

  /**
   * The servers as the conversation's process holds them - asked of the process, as `/mcp` is. `ifRunning`
   * answers only out of a process already up: raising one costs every server it is configured with.
   */
  private async mcpList(sessionId: string, ifRunning = false): Promise<void> {
    const tab = this.tabs.get(sessionId) ?? (ifRunning ? undefined : this.tab(sessionId))
    if (!tab || (ifRunning && !tab.process)) return
    const process = await this.processFor(tab)
    if (!process) return
    const answer = await process.request('mcp_status', {}, 30_000)
    if (!answer.response) {
      this.options.post({ type: 'mcpActionResult', ok: false, message: answer.error ?? '' })
      return
    }
    const servers = (Array.isArray(answer.response.mcpServers) ? (answer.response.mcpServers as Message[]) : []).map((server) => {
      const config = (server.config as Message | undefined) ?? {}
      const args = Array.isArray(config.args) ? config.args.filter((a): a is string => typeof a === 'string').join(' ') : ''
      return {
        name: str(server.name),
        status: str(server.status),
        scope: str(server.scope),
        transport: str(config.type),
        command: str(config.url).trim() || [str(config.command), args].filter((part) => part.trim()).join(' '),
        error: str(server.error),
      }
    })
    this.stats.noteMcp(servers.filter((server) => server.status === 'connected').length)
    this.options.post({ type: 'mcpServers', servers })
  }

  private async mcpReconnect(sessionId: string, name: string): Promise<void> {
    if (!name) return
    const tab = this.tab(sessionId)
    const process = await this.processFor(tab)
    if (!process) return
    const answer = await process.request('mcp_reconnect', { serverName: name }, 30_000)
    if (!answer.response) {
      this.options.post({ type: 'mcpActionResult', ok: false, message: answer.error ?? '' })
      return
    }
    this.options.post({ type: 'mcpActionResult', ok: true, message: shellWord('mcpReconnecting', name) })
    // The handshake takes seconds: asked at once, the status would be the previous one.
    this.later(3_000, () => void this.mcpList(sessionId))
  }

  /** A sign-in to a server: its address opens in the browser, the CLI catches the code, the list follows. */
  private async mcpAuthenticate(sessionId: string, name: string): Promise<void> {
    if (!name) return
    const tab = this.tab(sessionId)
    const process = await this.processFor(tab)
    if (!process) return
    const answer = await process.request('mcp_authenticate', { serverName: name }, 30_000)
    if (!answer.response) {
      this.options.post({ type: 'mcpActionResult', ok: false, message: answer.error ?? '' })
      return
    }
    const url = str(answer.response.authUrl)
    if (!url) {
      this.options.post({ type: 'mcpActionResult', ok: true, message: shellWord('mcpSignedIn', name) })
      this.later(2_000, () => void this.mcpList(sessionId))
      return
    }
    this.openExternal(url)
    this.options.post({ type: 'mcpActionResult', ok: true, message: shellWord('mcpSignInBrowser', name) })
    for (const delay of [10_000, 25_000, 60_000]) this.later(delay, () => void this.mcpList(sessionId))
  }

  /**
   * Adding and removing are config edits, through `claude mcp add|remove`. A server only comes up in a new
   * process, so the tab's process is raised again - after its turn, if one is running.
   */
  private async mcpEdit(sessionId: string, message: Message): Promise<void> {
    const name = str(message.name).trim()
    if (!name) return
    const args =
      message.type === 'mcpAdd'
        ? ['mcp', 'add', ...(str(message.transport) ? ['--transport', str(message.transport)] : []), name, str(message.command).trim()]
        : ['mcp', 'remove', name]
    if (message.type === 'mcpAdd' && !str(message.command).trim()) return
    const run = await runCli(this.executable, args, this.options.cwd)
    if (!run.ok) {
      this.options.post({ type: 'mcpActionResult', ok: false, message: run.stderr.trim() || run.stdout.trim() })
      return
    }
    this.options.post({
      type: 'mcpActionResult',
      ok: true,
      message: run.stdout.trim() || shellWord(message.type === 'mcpAdd' ? 'mcpAdded' : 'mcpRemoved', name),
    })
    const tab = this.tabs.get(sessionId)
    if (!tab?.process) return
    if (tab.status === 'running') this.restartPending.add(tab.id)
    else this.restartProcess(tab)
  }

  /** The tab's process raised again on the same conversation, and its servers asked for once it is up. */
  private restartProcess(tab: Tab): void {
    this.dropProcess(tab)
    this.start(tab)
    this.later(3_000, () => void this.mcpList(tab.id))
    this.runQueued(tab)
  }

  private async stopTask(sessionId: string, taskId: string): Promise<void> {
    const process = this.tabs.get(sessionId)?.process
    if (!process || !taskId) return
    const answer = await process.request('stop_task', { task_id: taskId })
    if (!answer.response) this.options.post({ type: 'error', sessionId, message: shellWord('stopTaskFailed', answer.error ?? '') })
  }

  // --- Claude Code's own settings and the improve button -------------------------------

  private claudeConfigMessage(entries?: ConfigEntry[], extra: Record<string, unknown> = {}): Record<string, unknown> {
    return { type: 'claudeConfig', settings: entries ? settingsOf(entries, this.options.cwd, this.settingSources()) : [], ...extra }
  }

  /** The `/config` screen: the catalogue the CLI prints, read once per executable, and the values from its files. */
  private async sendClaudeConfig(): Promise<ConfigEntry[] | undefined> {
    if (this.configCatalog?.executable === this.executable) {
      this.options.post(this.claudeConfigMessage(this.configCatalog.entries))
      return this.configCatalog.entries
    }
    this.options.post(this.claudeConfigMessage(undefined, { loading: true }))
    const run = await runCli(this.executable, ['-p', '--no-session-persistence'], this.options.cwd, '/config')
    const entries = parseCatalog(run.stdout)
    if (entries.length === 0) {
      const missing = !run.ok && /ENOENT|not found/i.test(run.stderr)
      this.options.post(this.claudeConfigMessage(undefined, { error: missing ? 'noCli' : 'unreadable' }))
      return undefined
    }
    this.configCatalog = { executable: this.executable, entries }
    this.options.post(this.claudeConfigMessage(entries))
    return entries
  }

  private async setClaudeConfig(key: string, value: string): Promise<void> {
    const entries = this.configCatalog?.entries
    const command = entries ? commandFor(entries, key, value) : undefined
    if (!entries || !command || this.configChanging) {
      this.options.post(this.claudeConfigMessage(entries, { outcome: { key, ok: false } }))
      return
    }
    this.configChanging = true
    const valueOf = (): string | undefined => settingsOf(entries.filter((e) => e.key === key), this.options.cwd, this.settingSources())[0]?.value
    const before = valueOf()
    const run = await runCli(this.executable, ['-p', '--no-session-persistence'], this.options.cwd, command)
    this.configChanging = false
    const after = valueOf()
    const free = entries.find((e) => e.key === key)?.free === true
    // A free value comes back as the CLI spelled it ("ja" is stored as "Japanese").
    const ok = run.ok && (after === undefined || after.toLowerCase() === value.trim().toLowerCase() || (free && after !== before))
    const said = (run.ok ? run.stdout : run.stderr).trim().slice(0, 400)
    this.options.post(this.claudeConfigMessage(entries, { outcome: { key, ok, ...(said ? { message: said } : {}) } }))
  }

  private async improve(sessionId: string, message: Message): Promise<void> {
    const id = str(message.id)
    if (!id) return
    const list = (value: unknown): string[] => (Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : [])
    const env = this.accounts.variables(this.accounts.current())
    if (!env) {
      this.options.post({ type: 'promptImproved', sessionId, id, error: shellWord('accountUnreachable') })
      return
    }
    const result = await improvePrompt(this.executable, this.options.cwd, {
      draft: str(message.draft),
      attachments: list(message.attachments),
      rejected: list(message.rejected),
      instructions: this.settings.value.improveInstructions ?? '',
      settingSources: this.flags.settingSources ? this.settingSources() || undefined : undefined,
      env,
    })
    this.options.post({ type: 'promptImproved', sessionId, id, ...result })
  }

  // --- Rewind and putting files back ------------------------------------------------

  private codeAnswer(answer: { response?: Record<string, unknown>; error?: string; ended?: boolean }): Code {
    return answer.response ? codeOf(answer.response) : codeOfError(answer.error ?? '', answer.ended)
  }

  /** The rewind dialog opening: what putting the code back to before the message would touch. */
  private async previewRewind(sessionId: string, uuid: string): Promise<void> {
    if (!isUuid(uuid)) return
    const answer = (code: Code): void => this.options.post({ type: 'rewindPreview', sessionId, uuid, code: forPreview(code, this.options.cwd) })
    if (!fileCheckpointing(this.options.cwd, this.settingSources())) {
      answer({ state: 'off' })
      return
    }
    const tab = this.tab(sessionId)
    const process = await this.processFor(tab)
    if (!process) return
    answer(this.codeAnswer(await process.request('rewind_files', { user_message_id: uuid, dry_run: true }, REWIND_TIMEOUT_MS)))
  }

  /**
   * Cut the conversation back to before a message, and/or put the code back as it was then. In the
   * order that lets a refusal touch nothing: the code is checked first (a dry run), the conversation is
   * cut next, the files are put back last - their copies survive the cut. What was queued at the press
   * was written about the dropped turns and goes with them; the questions of a stopped turn are withdrawn.
   * The outcome goes to the page; a fork's code part refused is said in the parent's feed instead.
   */
  private async rewind(sessionId: string, uuid: string, lastSeen: string, conversation: boolean, files: boolean, behindFork = false): Promise<void> {
    const tab = this.tabs.get(sessionId)
    if (!tab || !isUuid(uuid) || (!conversation && !files)) return
    const outcome = (fields: Record<string, unknown>): void => this.options.post({ type: 'rewindOutcome', sessionId, uuid, ...fields })
    const refuse = (reason: string, detail = ''): void => {
      if (behindFork) this.options.post({ type: 'error', sessionId, message: `FORK_CODE|${reason}|${detail}` })
      outcome({ ok: false, reason, ...(detail ? { detail } : {}) })
    }
    if (files && !fileCheckpointing(this.options.cwd, this.settingSources())) {
      refuse('code', 'off')
      return
    }
    if (files) await this.options.editor?.saveAll().catch(() => undefined)

    const queuedAtPress = conversation ? this.queue.of(sessionId).map((entry) => entry.id) : []
    if (conversation) this.rewinding.add(sessionId)
    if (conversation) this.carryOns.drop(sessionId)
    let stopped = false
    try {
      const process = await this.processFor(tab)
      if (!process) return
      if (files) {
        const code = this.codeAnswer(await process.request('rewind_files', { user_message_id: uuid, dry_run: true }, REWIND_TIMEOUT_MS))
        if (code.state !== 'ready') {
          refuse('code', detailOf(code))
          return
        }
      }
      if (!conversation && tab.status === 'running') {
        refuse('busy')
        return
      }

      let prefill = ''
      if (conversation) {
        for (let attempt = 0; ; attempt++) {
          const answer = await process.request(
            'rewind_conversation',
            { target_message_uuid: uuid, ...(isUuid(lastSeen) ? { last_seen_user_message_uuid: lastSeen } : {}), interrupt_if_running: true },
            REWIND_TIMEOUT_MS,
          )
          if (!answer.response) {
            refuse(refusalOfError(answer.error ?? '', answer.ended), answer.error ?? '')
            return
          }
          if (answer.response.rewound === true) {
            prefill = str(answer.response.prefillText)
            break
          }
          // A message written into the running turn sits unread: stopped, the turn hands it over, and the next try cuts it too.
          if (tab.status === 'running' && attempt < CUT_ATTEMPTS && waitsOnUnread(answer.response)) {
            process.interrupt()
            await sleep(CUT_RETRY_MS)
            continue
          }
          refuse(refusalOf(str(answer.response.reason)), str(answer.response.error) || str(answer.response.reason))
          return
        }
        stopped = tab.status === 'running'
        for (const id of queuedAtPress) this.queue.remove(sessionId, id)
        if (queuedAtPress.length > 0) this.options.post(this.queue.message(sessionId))
        this.withdrawAll(tab)
        this.options.post({ type: 'rewound', sessionId, uuid })
        void this.refreshContext(tab)
      }

      let filesOutcome = 'skipped'
      let detail = ''
      if (files) {
        const restored = await process.request('rewind_files', { user_message_id: uuid }, REWIND_TIMEOUT_MS)
        if (restored.response?.canRewind === true) filesOutcome = 'restored'
        else {
          filesOutcome = 'failed'
          detail = str(restored.response?.error) || restored.error || 'not restored'
          if (!conversation) {
            refuse('code', detail)
            return
          }
        }
      }
      outcome({ ok: true, conversation, prefill, files: filesOutcome, ...(detail ? { detail } : {}) })
    } finally {
      this.rewinding.delete(sessionId)
      // The cut stopped the turn and no `result` will come for it: it is ended here, after the answer.
      if (stopped) this.setStatus(tab, 'idle')
      else this.runQueued(tab)
    }
  }

  /** A turn's changes put back in these files - or, with `restore`, made again - and how each went. */
  private openDiff(rawPath: unknown, rawEdits: unknown): void {
    const editor = this.options.editor
    const [file] = requestsOf([{ path: rawPath, edits: rawEdits }])
    if (!editor?.openDiff || !file) return
    const target = path.resolve(this.options.cwd, file.path)
    const before = beforeTurn(target, file.edits)
    if (typeof before === 'object') {
      editor.openDiff(target, before.text, before.exists)
      return
    }
    const name = path.basename(target)
    const words = notices(this.panelLanguage())
    if (before === 'changed') {
      editor.notify?.(words.diffMoved(name))
      editor.openFile(target)
    } else {
      editor.notify?.(before === 'missing' ? words.diffGone(name) : words.diffUnreadable(name))
    }
  }

  private async revertChanges(sessionId: string, id: string, raw: unknown, restore: boolean): Promise<void> {
    const files = requestsOf(raw)
    if (!id || files.length === 0) return
    // What is unsaved in an editor goes to disk first, or the revert and the editor fight over the file.
    await this.options.editor?.saveAll().catch(() => undefined)
    this.options.post({
      type: 'changesReverted',
      sessionId,
      id,
      ...(restore ? { restore: true } : {}),
      files: files.map((file) => ({ path: file.path, outcome: applyToFile(path.resolve(this.options.cwd, file.path), file.edits, restore) })),
    })
  }

  // --- Tabs: order, closing, opening again ---------------------------------------------

  private reorder(order: Tab[]): void {
    const entries = new Map(order.map((tab) => [tab.id, tab]))
    this.tabs.clear()
    for (const [id, tab] of entries) this.tabs.set(id, tab)
    this.options.post(this.sessionsMessage())
  }

  /** A whole group (a tab and its forks) dragged before another group, or to the end. */
  private reorderGroups(groupId: string, beforeGroupId?: string): void {
    const all = [...this.tabs.values()]
    const group = (tab: Tab): string => tab.groupId ?? tab.id
    const moving = all.filter((tab) => group(tab) === groupId)
    if (moving.length === 0) return
    const rest = all.filter((tab) => group(tab) !== groupId)
    const at = beforeGroupId ? rest.findIndex((tab) => group(tab) === beforeGroupId) : -1
    this.reorder(at < 0 ? [...rest, ...moving] : [...rest.slice(0, at), ...moving, ...rest.slice(at)])
  }

  /** A fork dragged inside its own group: before another of its tabs, or to the group's end. */
  private reorderTabs(sessionId: string, beforeSessionId?: string): void {
    const tab = this.tabs.get(sessionId)
    if (!tab) return
    const group = tab.groupId ?? tab.id
    const rest = [...this.tabs.values()].filter((t) => t !== tab)
    const before = beforeSessionId ? rest.findIndex((t) => t.id === beforeSessionId && (t.groupId ?? t.id) === group) : -1
    let at = before
    if (at < 0) {
      const last = rest.map((t) => t.groupId ?? t.id).lastIndexOf(group)
      at = last < 0 ? rest.length : last + 1
    }
    this.reorder([...rest.slice(0, at), tab, ...rest.slice(at)])
  }

  /** A closed tab worth opening again: one with a conversation, a fork origin, a draft or something queued. */
  private keepClosed(tab: Tab): void {
    const draft = this.drafts[tab.id]
    const queue = this.queue.of(tab.id)
    if (!tab.conversationId && !tab.fork && !draft && queue.length === 0) return
    const state = stateOf(tab)
    this.closed.push({
      kind: 'chat',
      key: chatKey(state),
      title: tab.title,
      closedAt: Date.now(),
      tab: state,
      ...(draft ? { draft } : {}),
      ...(queue.length ? { queue } : {}),
    })
    this.options.post(this.closed.message())
  }

  /**
   * The tab closed last, or the row named: a conversation's tab comes back on its conversation (or its fork
   * origin), with its draft and what was queued; one of the panel's own tabs only the page can open.
   */
  private reopenTab(open: string[], key?: string): void {
    const held = (conversationId?: string): boolean => [...this.tabs.values()].some((tab) => conversationId !== undefined && tab.conversationId === conversationId)
    for (;;) {
      const entry = this.closed.take(key, (e) => (e.kind === 'panel' ? open.includes(e.id) : held(e.tab.conversationId)))
      if (!entry) break
      if (entry.kind === 'panel') {
        this.options.post({ type: 'tabReopened', panel: entry.id, ...(entry.place ? { place: entry.place } : {}) })
        break
      }
      const kept = entry.tab as unknown as TabState
      const onDisk = kept.conversationId !== undefined && transcriptFile(this.options.cwd, kept.conversationId) !== undefined
      if (!onDisk && !kept.fork && !entry.draft && !entry.queue?.length) {
        if (key) break
        continue
      }
      const id = this.tabs.has(kept.id) ? `session-${Date.now()}` : kept.id
      const own = id === kept.id
      const tab: Tab = {
        ...kept,
        id,
        conversationId: onDisk ? kept.conversationId : undefined,
        ...(own ? {} : { parentId: undefined, groupId: undefined, depth: undefined }),
        status: 'idle',
      }
      this.tabs.set(id, tab)
      if (entry.draft) this.drafts[id] = entry.draft
      for (const queued of (entry.queue ?? []) as QueueEntry[]) this.queue.add(id, queued)
      this.options.post(this.sessionsMessage())
      if (entry.queue?.length) this.options.post(this.queue.message(id))
      this.options.post({ type: 'drafts', drafts: this.drafts })
      if (tab.conversationId) this.resume(id, tab.conversationId, tab.title)
      else if (tab.fork) this.replayFork(tab)
      this.options.post({ type: 'tabReopened', sessionId: id })
      break
    }
    this.saveTabs()
    this.options.post(this.closed.message())
  }

  // --- The clipboard and pictures -----------------------------------------------------

  /** The system clipboard for the page, which on Linux does not trust its own (see webview/src/clipboard.ts). */
  private async clipboardRead(id: string): Promise<void> {
    let text = ''
    try {
      text = (await this.options.editor?.clipboardRead?.()) ?? ''
    } catch (error) {
      this.options.log(`the clipboard could not be read: ${String(error)}`)
    }
    this.options.post({ type: 'clipboard', id, text, html: '', image: '' })
  }

  /** Where the picture behind a chip is (PreviewPlace / PicturePlace in protocol.ts), as bytes or a file. */
  private pictureAt(place: unknown): { file?: string; bytes?: { mediaType: string; data: string } } | undefined {
    const at = (place ?? {}) as Message
    const image = typeof at.image === 'number' ? at.image : -1
    switch (at.kind) {
      case 'file': {
        const file = path.resolve(this.options.cwd, str(at.path))
        return fs.existsSync(file) ? { file } : undefined
      }
      case 'queued': {
        const entry = this.queue.of(str(at.sessionId)).find((e) => e.id === str(at.id))
        const bytes = entry?.images[image]
        return bytes ? { bytes } : undefined
      }
      case 'said': {
        const tab = this.tabs.get(str(at.sessionId))
        const sources = [tab?.conversationId, tab?.fork?.source].filter((id): id is string => Boolean(id))
        for (const conversation of sources) {
          const file = transcriptFile(this.options.cwd, conversation)
          const bytes = file ? pictureInTranscript(file, str(at.uuid), image) : undefined
          if (bytes) return { bytes }
        }
        return undefined
      }
      case 'bytes': {
        const match = str(at.data).match(/^data:([^;,]+);base64,(.*)$/s)
        return match ? { bytes: { mediaType: match[1], data: match[2] } } : undefined
      }
      default:
        return undefined
    }
  }

  /** The picture under the pointer; empty when there is none to read, so the preview says so. */
  private previewImage(id: string, place: unknown): void {
    if (!id) return
    const found = this.pictureAt(place)
    let data = ''
    if (found?.file) data = dataUrlOfFile(found.file) ?? ''
    else if (found?.bytes) data = `data:${found.bytes.mediaType};base64,${found.bytes.data}`
    this.options.post({ type: 'imagePreview', id, data })
  }

  /** A click on a picture's chip: a file opens as itself; bytes are kept as a file first. */
  private openPicture(id: string, place: unknown): void {
    const found = this.pictureAt(place)
    const file = found?.file ?? (found?.bytes ? this.pictures.keep(Buffer.from(found.bytes.data, 'base64'), found.bytes.mediaType) : undefined)
    if (!file || !this.options.editor) {
      this.options.post({ type: 'pictureUnopened', id })
      return
    }
    this.options.editor.openFile(file)
  }

  /** The statistics drawn as a picture to share: into Downloads, and said so. */
  private saveImage(name: string, data: string): void {
    if (!data) return
    try {
      const file = saveDownload(name, data)
      this.options.editor?.notify?.(notices(this.panelLanguage()).pictureSaved(path.basename(file), path.dirname(file)))
    } catch (error) {
      this.options.log(`the picture could not be saved: ${String(error)}`)
    }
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
    const process = await this.processFor(tab)
    if (!process) return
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
        this.options.post({ type: 'model', sessionId, model: previous, applied: false, error: shellWord('modelSwitchFailed') })
      }
    })
  }

  private close(sessionId: string): void {
    const tab = this.tabs.get(sessionId)
    if (tab) this.keepClosed(tab)
    tab?.process?.kill()
    this.tabs.delete(sessionId)
    this.trail.forget(sessionId)
    this.modStates.clear(sessionId)
    if (this.addedCommands.forget(sessionId)) this.sendAddedCommands()
    this.queue.clear(sessionId)
    this.carryOns.drop(sessionId)
    this.limitStops.delete(sessionId)
    this.helpers.delete(sessionId)
    this.shownWaits.delete(sessionId)
    this.stats.noteSessionClosed(sessionId)
    delete this.drafts[sessionId]
    this.options.post(this.sessionsMessage())
  }

  // --- The CLI answers ----------------------------------------------------------

  private start(tab: Tab): ClaudeProcess | undefined {
    tab.account = this.accounts.current()
    const accountVariables = this.accounts.variables(tab.account)
    if (!accountVariables) {
      // Never the CLI's own sign-in instead: that turn would run, and be billed, on another subscription.
      this.options.post({
        type: 'error',
        sessionId: tab.id,
        message: shellWord('newTabAccountUnreachable'),
      })
      return undefined
    }
    this.options.log(`starting claude for ${tab.id}`)
    this.lastActive.set(tab.id, Date.now())
    this.trail.note(tab.id, `started${tab.conversationId ? ' (resume)' : ''}`)
    // The mods run inside the process: a new one loads them anew, and what the old one had standing goes.
    this.letModsGo(tab)
    if (this.addedCommands.forget(tab.id)) this.sendAddedCommands()
    const process = new ClaudeProcess({
      executable: this.executable,
      cwd: this.options.cwd,
      model: tab.model,
      effort: tab.effort,
      mode: tab.mode,
      // A conversation id the CLI handed out before a word was written has nothing to resume onto.
      resume: tab.conversationId && transcriptFile(this.options.cwd, tab.conversationId) ? tab.conversationId : undefined,
      // A fork not started yet comes up as a new conversation holding its source up to the line it was cut at.
      fork: !tab.conversationId && tab.fork?.at ? { from: tab.fork.source, at: tab.fork.at } : undefined,
      settingSources: this.flags.settingSources ? this.settingSources() || undefined : undefined,
      // Copies of the files the agent's tools change, for rewinding the code - as the terminal keeps them.
      env: {
        ...accountVariables,
        ...(fileCheckpointing(this.options.cwd, this.settingSources()) ? { CLAUDE_CODE_ENABLE_SDK_FILE_CHECKPOINTING: '1' } : {}),
      },
      allowBypass: this.flags.allowBypass,
      promptSuggestions: this.flags.promptSuggestions && promptSuggestions(this.options.cwd, this.settingSources()),
      onEvent: (event) => this.receive(tab, event),
      onStderr: (text) => {
        this.options.log(`claude stderr (${tab.id}): ${text.trim()}`)
        this.trail.note(tab.id, `stderr: ${text.trim()}`)
      },
      onExit: (code) => {
        this.options.log(`claude exited (${tab.id}) with ${code}`)
        this.trail.note(tab.id, `exited with ${code}`)
        // A process we replaced on purpose has already been forgotten; only report the live one.
        if (tab.process !== process) return
        tab.process = undefined
        this.withdrawAll(tab)
        this.letModsGo(tab)
        this.setStatus(tab, 'idle')
        if (code !== 0) this.options.post({ type: 'processExited', sessionId: tab.id, exitCode: code })
      },
    })
    tab.process = process
    this.options.post({ type: 'account', sessionId: tab.id, accountId: tab.account })
    if (this.settingSources() && !this.flags.settingSources) {
      this.options.log(`this claude does not know ${SETTING_SOURCES_FLAG}: every settings layer is loaded`)
    }
    if (tab.fast) void process.control('apply_flag_settings', { settings: { fastMode: true } })
    return process
  }

  private async photograph(tab: Tab, turn: string): Promise<void> {
    const snapshot = await takeSnapshot(this.options.cwd).catch(() => undefined)
    if (snapshot) this.footprints.set(tab.id, { snapshot, turn })
    else this.footprints.delete(tab.id)
  }

  /**
   * The process's events, with one stop: a turn's result waits for what the turn did to the files, said first as
   * `files_settled` (see settleChanges in the page) - the list it closes takes the files from there.
   */
  private receive(tab: Tab, event: Record<string, unknown>): void {
    const held = this.held.get(tab.id)
    if (held) {
      held.push(event)
      return
    }
    const print = event.type === 'result' ? this.footprints.get(tab.id) : undefined
    if (!print) {
      this.onEvent(tab, event)
      return
    }
    this.footprints.delete(tab.id)
    this.held.set(tab.id, [event])
    void footprint(print.snapshot)
      .catch(() => [])
      .then((files) => {
        const events = this.held.get(tab.id) ?? []
        this.held.delete(tab.id)
        if (this.disposed || this.tabs.get(tab.id) !== tab) return
        if (files.length > 0) {
          this.footprintStore.keep(print.turn, files)
          this.options.post({ type: 'agent', sessionId: tab.id, event: { type: 'files_settled', turn: print.turn, files } })
        }
        for (const one of events) this.onEvent(tab, one)
      })
  }

  private onEvent(tab: Tab, event: Record<string, unknown>): void {
    this.lastActive.set(tab.id, Date.now())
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

    // A mod speaking to a surface this side never attached: kept, sent or dropped by its kind (see Mods.ts).
    const modKind = modKindOf(event)
    if (modKind) {
      if (modKind === 'drop') return
      if (modKind === 'state') {
        const slot = modSlotOf(event)
        if (slot) this.modStates.keep(tab.id, slot, event)
      }
      this.options.post({ type: 'agent', sessionId: tab.id, event })
      return
    }
    // The later catalogue says what a mod registered after the first one, and goes no further: nobody draws it.
    const changed = changedCommands(event)
    if (changed) {
      if (this.addedCommands.noteChanged(tab.id, changed)) this.sendAddedCommands()
      return
    }
    if (event.type === 'system' && event.subtype === 'init' && Array.isArray(event.slash_commands)) {
      this.addedCommands.noteCatalogue(tab.id, event.slash_commands.map(String))
    }

    if (event.type === 'system' && event.subtype === 'init' && typeof event.session_id === 'string') {
      if (tab.conversationId !== event.session_id) {
        tab.conversationId = event.session_id
        this.options.post({ type: 'conversation', sessionId: tab.id, conversationId: event.session_id })
        this.saveTabs()
        void this.refreshContext(tab)
      }
    }

    this.noteCarryOnFacts(tab, event)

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
    // With more than one account, a conversation's own answer may be another account's cached figures.
    if (this.accounts.registry.read().accounts.some((account) => !isPending(account))) {
      this.accountUsage.request(tab.account ?? '')
      return
    }
    const answer = await tab.process?.control('get_usage')
    if (!answer) return
    // The panel files subscription windows by account; '' is the CLI's ordinary sign-in.
    this.options.post({ type: 'usage', account: tab.account ?? '', ...parseUsage(answer) })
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

  /**
   * New conversations start on another account, or its sign-in changed: the gate and the catalogue follow,
   * and so does every open tab - choosing an account means "this is what I am working on now".
   */
  private accountChanged(): void {
    this.modelsAsked = false
    void this.sendAuth()
    const target = this.accounts.current()
    for (const tab of this.tabs.values()) if (tab.process && tab.account !== target) this.moveTab(tab)
    this.scenarios.followAccount(target)
  }

  /**
   * A tab onto the account in use: a new process over the same transcript, since the CLI reads its
   * credential once, at start. A quiet tab just lets its process go - the next message raises one on the
   * new account. A turn under way is stopped the way Stop does it, and the move lands when it has ended.
   */
  private moveTab(tab: Tab): void {
    const process = tab.process
    if (!process || this.moving.get(tab.id)?.process === process) return
    // A limit's wait goes on at once on the other account.
    const owed = this.carryOns.of(tab.id)
    if (owed?.reason === 'limit') this.carryOns.set(tab.id, limitAcross(owed))
    if (tab.status !== 'running') {
      this.dropProcess(tab)
      this.runQueued(tab)
      return
    }
    // Marked now rather than when the move lands: the stop is already on its way to the CLI.
    this.carryOns.owe(tab.id, { reason: 'accountSwitch' })
    process.interrupt()
    this.options.post({ type: 'turnStopped', sessionId: tab.id, reason: 'account' })
    const timer = setTimeout(() => {
      // A turn that would not stop is a tab left on the subscription the person moved away from.
      if (this.moving.get(tab.id)?.process !== process) return
      this.moving.delete(tab.id)
      if (tab.process === process) {
        this.dropProcess(tab)
        this.setStatus(tab, 'idle')
      }
    }, this.options.accountMoveDeadlineMs ?? ACCOUNT_MOVE_DEADLINE_MS)
    timer.unref()
    this.moving.set(tab.id, { process, timer })
  }

  /** At the end of a turn, before the queue goes: the move or the relaunch waiting on it. */
  private settleMove(tab: Tab): void {
    const move = this.moving.get(tab.id)
    if (move) {
      this.moving.delete(tab.id)
      clearTimeout(move.timer)
      if (tab.process === move.process && tab.account !== this.accounts.current()) this.dropProcess(tab)
    }
    if (this.renewing.delete(tab.id) && tab.process) this.dropProcess(tab)
  }

  /**
   * What the stream says that a carry-on is decided by: when a limit resets, a turn the limit refused, a
   * turn that went through, and the background agents the process holds.
   */
  private noteCarryOnFacts(tab: Tab, event: Record<string, unknown>): void {
    const now = Date.now()
    const limit = rateLimitOf(event, now)
    if (limit?.stopped) this.limitStops.set(tab.id, limit.resetsAt)
    if (isLimitRefusal(event)) {
      const wait = limitWait(now, this.limitStops.get(tab.id), this.carryOns.lastSaid(tab.id))
      this.limitStops.delete(tab.id)
      if (wait) this.carryOns.owe(tab.id, wait)
    }
    if (event.type === 'result' && event.is_error !== true && event.subtype === 'success') this.carryOns.answered(tab.id)

    const taskId = str(event.task_id)
    const helping = event.type === 'system' && typeof event.subtype === 'string' && event.subtype.startsWith('task_')
    if (!helping && !(typeof event.parent_tool_use_id === 'string' && event.parent_tool_use_id)) return
    let helpers = this.helpers.get(tab.id)
    if (!helpers) this.helpers.set(tab.id, (helpers = { pending: new Set(), heard: 0 }))
    helpers.heard = now
    // A terminal command is not an agent: nobody waits for a dev server's report.
    if (event.subtype === 'task_started' && taskId && event.task_type !== 'local_bash') helpers.pending.add(taskId)
    if (event.subtype === 'task_notification' && taskId) helpers.pending.delete(taskId)
  }

  /** The wait a tab's screen shows, said when it changes, and the clock that keeps the carry-ons. */
  private carryOnChanged(sessionId: string): void {
    const owed = this.carryOns.of(sessionId)
    const now = Date.now()
    const until = owed?.reason === 'limit' && !owed.silent && owed.notBefore !== undefined && owed.notBefore > now ? owed.notBefore : undefined
    if (this.shownWaits.get(sessionId) !== until && (until !== undefined || this.shownWaits.has(sessionId))) {
      this.options.post({ type: 'carryOnWait', sessionId, ...(until !== undefined ? { until, ...(owed?.guess ? { guess: true } : {}) } : {}) })
    }
    if (until === undefined) this.shownWaits.delete(sessionId)
    else this.shownWaits.set(sessionId, until)
    this.scheduleCarryOns()
  }

  /**
   * A tick at the next carry-on, and at least every minute: a timer counts the time the machine was awake,
   * and a laptop that slept through the night would wake with the limit reset and the timer hours ahead.
   */
  private scheduleCarryOns(): void {
    if (this.carryOnTimer) clearTimeout(this.carryOnTimer)
    this.carryOnTimer = undefined
    const next = this.carryOns.nextAt()
    if (next === undefined || this.disposed) return
    this.carryOnTimer = setTimeout(() => {
      this.carryOnTimer = undefined
      for (const id of this.carryOns.due(Date.now())) {
        const tab = this.tabs.get(id)
        if (tab) this.runQueued(tab)
        else this.carryOns.drop(id)
      }
      this.scheduleCarryOns()
    }, Math.max(0, Math.min(next - Date.now(), 60_000)))
    this.carryOnTimer.unref()
  }

  /** The minute's check: the processes of tabs left alone long enough are let go (see IdleSleep.ts). */
  sleepIdle(now = Date.now()): void {
    if (this.disposed) return
    const minutes = sleepMinutes(this.options.editor?.idleSleepMinutes?.())
    if (minutes === 0) return
    const waiting = new Map<string, number>()
    for (const pending of [this.permissions, this.plans, this.asks]) {
      for (const { tab } of pending.values()) waiting.set(tab.id, (waiting.get(tab.id) ?? 0) + 1)
    }
    for (const tab of this.tabs.values()) {
      const helpers = this.helpers.get(tab.id)
      const facts: SleepFacts = {
        idleProcess: tab.process !== undefined && tab.status === 'idle',
        resumable: tab.conversationId !== undefined && transcriptFile(this.options.cwd, tab.conversationId) !== undefined,
        waiting: waiting.get(tab.id) ?? 0,
        queued: this.queue.of(tab.id).length,
        owed: this.carryOns.of(tab.id) !== undefined,
        helpers: helpers !== undefined && helpersAtWork(helpers.pending.size, helpers.heard, now),
        moving: this.moving.has(tab.id) || this.renewing.has(tab.id) || this.restartPending.has(tab.id),
        mods: this.modStates.of(tab.id).length > 0,
        lastActive: this.lastActive.get(tab.id) ?? now,
      }
      if (!dueToSleep(facts, now, minutes)) continue
      this.options.log(`claude asleep for ${tab.id} after ${minutes} min idle`)
      this.trail.note(tab.id, 'asleep')
      this.dropProcess(tab)
    }
  }

  /** A tab put on screen from outside the panel - the status bar's click. */
  showTab(sessionId: string): void {
    if (this.tabs.has(sessionId)) this.options.post({ type: 'activeTab', sessionId })
  }

  private statusMoved(message: unknown): void {
    for (const one of Array.isArray(message) ? (message as unknown[]) : [message]) {
      const live = one as { type?: unknown; runs?: unknown }
      if (live?.type !== 'scenarioLive' || !Array.isArray(live.runs)) continue
      this.scenarioRuns = (live.runs as { scenarioName?: unknown; state?: unknown }[]).map((run) => ({
        name: str(run.scenarioName),
        going: run.state === 'starting' || run.state === 'running',
        blocked: run.state === 'blocked',
      }))
    }
    if (this.statusQueued) return
    this.statusQueued = true
    queueMicrotask(() => {
      this.statusQueued = false
      this.refreshStatus()
    })
  }

  private refreshStatus(): void {
    const say = this.options.editor?.statusSummary
    if (this.disposed || !say) return
    const waiting = new Map<string, number>()
    for (const pending of [this.permissions, this.plans, this.asks]) {
      for (const { tab } of pending.values()) waiting.set(tab.id, (waiting.get(tab.id) ?? 0) + 1)
    }
    const now = Date.now()
    const tabs: TabFacts[] = [...this.tabs.values()].map((tab) => {
      const until = this.shownWaits.get(tab.id)
      return { id: tab.id, title: tab.title, running: tab.status === 'running', waiting: waiting.get(tab.id) ?? 0, ...(until !== undefined ? { limitUntil: until } : {}) }
    })
    // A limit runs out without anybody saying so: the bar is looked at again just after.
    clearTimeout(this.statusTimer)
    const next = Math.min(...tabs.map((tab) => (tab.limitUntil !== undefined && tab.limitUntil > now ? tab.limitUntil : Infinity)))
    if (next !== Infinity) {
      this.statusTimer = setTimeout(() => this.refreshStatus(), Math.min(next - now + 1000, 60_000))
      this.statusTimer.unref()
    }
    const summary = statusSummary(tabs, this.scenarioRuns, this.panelLanguage(), now)
    const shown = JSON.stringify(summary ?? null)
    if (shown === this.shownStatus) return
    this.shownStatus = shown
    say(summary)
  }

  /** The language the panel speaks: chosen in its settings, else the editor's. */
  private panelLanguage(): string {
    return this.settings.value.language || this.ideLanguage()
  }

  /** An account signed in again into a new drawer: its live processes still read the deleted one. */
  private relaunchOn(id: string): void {
    for (const tab of this.tabs.values()) {
      if (!tab.process || tab.account !== id) continue
      // The same subscription on both sides: a turn under way keeps its answer and is relaunched after it.
      if (tab.status === 'running') this.renewing.add(tab.id)
      else this.dropProcess(tab)
    }
  }

  /**
   * The tab's process goes: what it held - cards waiting on it, mods' states, background agents and
   * commands - goes with it, and the page is told so it can close what was still ticking.
   */
  private dropProcess(tab: Tab): void {
    const old = tab.process
    if (!old) return
    tab.process = undefined
    // Background agents die with the process; the agent would wait for their reports for ever.
    const helpers = this.helpers.get(tab.id)
    this.helpers.delete(tab.id)
    if (helpers && helpersAtWork(helpers.pending.size, helpers.heard, Date.now())) this.carryOns.owe(tab.id, { reason: 'restart' })
    this.withdrawAll(tab)
    this.letModsGo(tab)
    old.kill()
    this.options.post({ type: 'processReplaced', sessionId: tab.id })
  }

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
    if (!this.options.editor) {
      this.options.post({ type: 'authProblem', code: 'no-terminal' })
      return
    }
    // Into the drawer of the account in force: the one whose sign-in the gate is asking for.
    const variables = this.accounts.variables(this.accounts.current())
    if (!variables) {
      this.options.post({ type: 'authProblem', code: 'no-drawer' })
      return
    }
    await this.options.editor.runInTerminal(
      action === 'login' ? 'Claude sign-in' : 'Claude sign-out',
      this.executable,
      ['auth', action],
      variables,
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
    this.useExecutable(path, true)
    await this.sendAuth()
  }

  /** `codeside.claudePath` changed in VSCode's settings. */
  executableChanged(path: string): void {
    if (this.useExecutable(path)) void this.sendAuth()
  }

  /** New processes start from [path]; `force` reads its flags again even when it is the same one. */
  private useExecutable(path: string, force = false): boolean {
    const executable = path || 'claude'
    if (!force && executable === this.executable) return false
    this.executable = executable
    this.cliVersion = undefined
    this.modelsAsked = false
    void this.sendModeAvailability()
    return true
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
        const turns = files[0] ? readPage(files[0], undefined, Number.MAX_SAFE_INTEGER).events.filter(isPrompt).map((event) => str(event.uuid)) : []
        if (files.length > 0) await this.options.editor?.trash(files)
        const held = turnsHeld(projectDirectories(this.options.cwd), turns)
        this.footprintStore.forget(turns.filter((turn) => !held.has(turn)))
      } catch (error) {
        this.options.log(`could not move conversation ${id} to the trash: ${String(error)}`)
        outcome = 'refused'
      }
    }
    if (outcome === 'trashed' && this.closed.forget(id)) {
      this.saveTabs()
      this.options.post(this.closed.message())
    }
    this.options.post({ type: 'historyDeleted', id, outcome })
    this.options.post(this.historyMessage())
  }

  private history(): ReturnType<typeof listConversations> {
    try {
      return listConversations(this.options.cwd, undefined, this.scenarioConversations.all())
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
      this.options.post({ type: 'error', sessionId, message: shellWord('conversationGone') })
      return
    }
    this.stats.noteResumed(sessionId, conversationId)
    const read = readPage(file)
    const page = { ...read, events: this.footprintStore.withFootprints(read.events) }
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
      entries: this.footprintStore.withFootprints(page.events),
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
      // A mod's question has no call in the conversation for the feed to draw its card from.
      if (isModQuestion(request.toolUseId)) this.options.post(this.modQuestionMessage(tab, request))
      return
    }

    this.permissions.set(request.requestId, { tab, request })
    this.options.post(this.permissionMessage(tab, request))
  }

  private permissionMessage(tab: Tab, request: ToolPermission): Message {
    return {
      type: 'permission',
      id: request.requestId,
      sessionId: tab.id,
      toolName: request.toolName,
      target: target(request.toolName, request.input),
      command: command(request.toolName, request.input),
      mode: tab.mode,
      ...(request.reason ? { reason: request.reason } : {}),
      ...(rememberRules(request).length === 0 ? { rememberable: false } : {}),
      ...(request.agentId ? { agentId: request.agentId } : {}),
    }
  }

  private modQuestionMessage(tab: Tab, request: ToolPermission): Message {
    return { type: 'agent', sessionId: tab.id, event: modQuestionEvent(request.toolUseId ?? '', request.input) }
  }

  /** What the CLI still waits on and only a card of ours shows: a reloaded page has none of them. */
  private waitingCards(): Message[] {
    return [
      ...[...this.permissions.values()].map(({ tab, request }) => this.permissionMessage(tab, request)),
      ...[...this.asks.values()].filter(({ request }) => isModQuestion(request.toolUseId ?? '')).map(({ tab, request }) => this.modQuestionMessage(tab, request)),
    ]
  }

  private decide(id: string, decision: string): void {
    const pending = this.permissions.get(id)
    if (!pending) return
    this.permissions.delete(id)
    const { tab, request } = pending
    const response = decision === 'deny' ? deny('') : allow(request.input, decision === 'always' ? rememberRules(request) : [])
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
  /** The process whose mods put a state on the screen is gone or replaced: take the state off. */
  private letModsGo(tab: Tab): void {
    for (const slot of this.modStates.clear(tab.id)) {
      const event = clearedState(slot)
      if (event) this.options.post({ type: 'agent', sessionId: tab.id, event })
    }
  }

  private sendAddedCommands(): void {
    this.options.post({ type: 'addedCommands', hints: this.addedCommands.all() })
  }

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
    this.lastActive.set(tab.id, Date.now())
    if (tab.status === status) return
    tab.status = status
    this.stats.noteStatus(tab.id, status === 'running')
    this.options.post({ type: 'status', sessionId: tab.id, state: status })
    // The turn is over, whichever way it ended: a process waiting to be raised again goes first, then the queue.
    if (status === 'idle') this.settleMove(tab)
    if (status === 'idle' && this.restartPending.delete(tab.id)) this.restartProcess(tab)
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
      ...textSizes(this.options.editor?.fontSize?.(), this.settings.value.textSize),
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
  private async authStatus(): Promise<{ installed: boolean; loggedIn: boolean; email?: string; executablePath?: string }> {
    const status = await cliAuthStatus(this.executable, this.options.cwd, this.accounts.variables(this.accounts.current()) ?? {})
    return {
      installed: status.installed,
      loggedIn: status.loggedIn,
      ...(status.email ? { email: status.email } : {}),
      ...(this.executable !== 'claude' ? { executablePath: this.executable } : {}),
    }
  }
}
