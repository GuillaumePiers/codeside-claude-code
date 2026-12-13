import * as fs from 'node:fs'
import * as vscode from 'vscode'
import { type EditorSnapshot, MAX_SELECTION_CHARS } from './core/EditorContext'
import { SessionHub } from './core/SessionHub'
import type { PanelKeyName } from './core/PanelKeys'
import type { Problem } from './core/Problems'
import { StatusBar } from './StatusBar'
import { terminalSelection } from './TerminalSelection'
import { TurnDiffs } from './TurnDiffs'

/**
 * Hosts the original React interface (built into webview/dist) inside a VSCode side panel and
 * connects it to the SessionHub, which runs the `claude` CLI.
 */
/** The panel's own keys, each a `codeside.<name>` command bound in package.json. */
export const PANEL_KEYS: PanelKeyName[] = ['nextTab', 'previousTab', 'newTab', 'closeTab', 'reopenTab', 'queue']

/**
 * The keys as package.json binds them on this platform, for the cheat sheet. What a person rebinds in
 * their own keybindings.json is not read: the screen's "change them" opens that editor.
 */
const panelKeyBindings = (context: vscode.ExtensionContext): Partial<Record<PanelKeyName, string[]>> => {
  const bindings = ((context.extension.packageJSON as { contributes?: { keybindings?: { command: string; key?: string; mac?: string }[] } })
    .contributes?.keybindings ?? [])
  const keys: Partial<Record<PanelKeyName, string[]>> = {}
  for (const name of PANEL_KEYS) {
    const binding = bindings.find((b) => b.command === `codeside.${name}`)
    const key = process.platform === 'darwin' ? (binding?.mac ?? binding?.key) : binding?.key
    if (key) keys[name] = [key]
  }
  return keys
}

const SETTINGS_KEY = 'codeside.settings'
const TABS_KEY = 'codeside.tabs'
const PROJECT_KEY = 'codeside.project'
/** Keys used while the extension was called CC Panel: read once so nothing set before the rename is lost. */
const OLD_SETTINGS_KEY = 'ccPanel.settings'
const OLD_TABS_KEY = 'ccPanel.tabs'

/**
 * A file's path as the agent reads it: from the project (the first workspace folder, where claude runs), or in
 * full for a file of another folder of the workspace or outside it.
 */
const projectPath = (uri: vscode.Uri): string => {
  const root = vscode.workspace.workspaceFolders?.[0]?.uri
  const folder = vscode.workspace.getWorkspaceFolder(uri)?.uri
  return root && folder?.toString() === root.toString() ? vscode.workspace.asRelativePath(uri, false) : uri.fsPath
}

/** The open file and selection, as the agent will be told about them; undefined for a file it cannot read. */
const editorSnapshot = (): EditorSnapshot | undefined => {
  const editor = vscode.window.activeTextEditor
  if (!editor || editor.document.uri.scheme !== 'file') return undefined
  const document = editor.document
  const path = projectPath(document.uri)
  const name = document.uri.path.split('/').pop() ?? path
  const selection = editor.selection
  if (selection.isEmpty) return { path, name }
  const endLine = selection.end.character === 0 && selection.end.line > selection.start.line
    ? selection.end.line - 1
    : selection.end.line
  const text = document.getText(selection)
  return {
    path,
    name,
    selection: {
      startLine: selection.start.line + 1,
      endLine: endLine + 1,
      ...(text.length <= MAX_SELECTION_CHARS ? { text } : {}),
    },
  }
}

export class PanelViewProvider implements vscode.WebviewViewProvider {
  static readonly viewId = 'codeside.panel'

  private hub?: SessionHub
  /** The page on screen; the hub and its processes outlive it (a view moved elsewhere is a new page). */
  private view?: vscode.WebviewView
  private readonly diffs = new TurnDiffs()
  private readonly statusBar = new StatusBar()

  constructor(
    private readonly context: vscode.ExtensionContext,
    private readonly log: vscode.OutputChannel,
  ) {
    context.subscriptions.push(this.diffs, this.statusBar)
  }

  resolveWebviewView(view: vscode.WebviewView): void {
    const dist = vscode.Uri.joinPath(this.context.extensionUri, 'webview', 'dist')

    view.webview.options = {
      enableScripts: true,
      // The page may only load files from its own build folder.
      localResourceRoots: [dist],
    }
    view.webview.html = this.renderHtml(view.webview, dist)

    this.view = view
    const hub = (this.hub ??= this.createHub())
    const messages = view.webview.onDidReceiveMessage((payload: unknown) => {
      try {
        hub.handle((typeof payload === 'string' ? JSON.parse(payload) : payload) as Record<string, unknown>)
      } catch (error) {
        this.log.appendLine(`unreadable message from the page: ${String(error)}`)
      }
    })
    view.onDidDispose(() => {
      messages.dispose()
      if (this.view === view) this.view = undefined
    })
  }

  private createHub(): SessionHub {
    const hub = new SessionHub({
      cwd: vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? process.cwd(),
      executable: vscode.workspace.getConfiguration('codeside').get<string>('claudePath') || 'claude',
      version: String((this.context.extension.packageJSON as { version?: string }).version ?? ''),
      post: (message) => void this.view?.webview.postMessage(message),
      log: (line) => this.log.appendLine(line),
      // The statistics are about the person, across projects and windows: one file for the machine.
      statsFile: vscode.Uri.joinPath(this.context.globalStorageUri, 'statistics.json').fsPath,
      panelKeys: panelKeyBindings(this.context),
      picturesDir: vscode.Uri.joinPath(this.context.globalStorageUri, 'pasted').fsPath,
      searchDir: vscode.Uri.joinPath(this.context.globalStorageUri, 'search').fsPath,
      ideName: vscode.env.appName,
      ideVersion: vscode.version,
      // Settings follow the person across projects, as they did in the JetBrains plugin.
      store: {
        get: () => this.context.globalState.get(SETTINGS_KEY) ?? this.context.globalState.get(OLD_SETTINGS_KEY),
        set: (value) => void this.context.globalState.update(SETTINGS_KEY, value),
      },
      projectStore: {
        get: () => this.context.workspaceState.get(PROJECT_KEY),
        set: (value) => void this.context.workspaceState.update(PROJECT_KEY, value),
      },
      // Open tabs and drafts belong to this project, so they live in the workspace's own state.
      tabStore: {
        get: () => this.context.workspaceState.get(TABS_KEY) ?? this.context.workspaceState.get(OLD_TABS_KEY),
        set: (value) => void this.context.workspaceState.update(TABS_KEY, value),
      },
      editor: {
        isDark: () =>
          vscode.window.activeColorTheme.kind === vscode.ColorThemeKind.Dark ||
          vscode.window.activeColorTheme.kind === vscode.ColorThemeKind.HighContrast,
        language: () => vscode.env.language,
        dockSide: () => dockSide(),
        snapshot: () => editorSnapshot(),
        runInTerminal: (name, command, args, env) =>
          new Promise<void>((resolve) => {
            const terminal = vscode.window.createTerminal({
              name,
              shellPath: command,
              shellArgs: args,
              cwd: vscode.workspace.workspaceFolders?.[0]?.uri,
              ...(env ? { env } : {}),
            })
            terminal.show()
            const closed = vscode.window.onDidCloseTerminal((which) => {
              if (which !== terminal) return
              closed.dispose()
              resolve()
            })
          }),
        setExecutablePath: async (path) => {
          await vscode.workspace
            .getConfiguration('codeside')
            .update('claudePath', path, vscode.ConfigurationTarget.Global)
        },
        trash: async (paths) => {
          for (const p of paths) {
            await vscode.workspace.fs.delete(vscode.Uri.file(p), { recursive: true, useTrash: true })
          }
        },
        saveAll: async () => {
          await vscode.workspace.saveAll(false)
        },
        monoFamily: () =>
          (vscode.workspace.getConfiguration('editor').get<string>('fontFamily') ?? '')
            .split(',')[0]
            .trim()
            .replace(/^['"]|['"]$/g, ''),
        fontSize: () => vscode.workspace.getConfiguration('editor').get<unknown>('fontSize'),
        openFile: (filePath, line, column, endLine, endColumn) => void this.openFile(filePath, line, column, endLine, endColumn),
        pickPaths: async () =>
          ((await vscode.window.showOpenDialog({
            canSelectFiles: true,
            canSelectFolders: true,
            canSelectMany: true,
            defaultUri: vscode.workspace.workspaceFolders?.[0]?.uri,
          })) ?? [])
            .filter((uri) => uri.scheme === 'file')
            .map((uri) => uri.fsPath),
        openDiff: (filePath, before, exists) => void this.diffs.open(filePath, before, exists),
        statusSummary: (summary) => this.statusBar.show(summary),
        idleSleepMinutes: () => vscode.workspace.getConfiguration('codeside').get<unknown>('idleSleepMinutes'),
        openExternal: (url) => void vscode.env.openExternal(vscode.Uri.parse(url)),
        clipboardWrite: (text) => void vscode.env.clipboard.writeText(text),
        clipboardRead: () => Promise.resolve(vscode.env.clipboard.readText()),
        notify: (text) => void vscode.window.showInformationMessage(text),
        openKeymap: () => void vscode.commands.executeCommand('workbench.action.openGlobalKeybindings', 'codeside.'),
        isAway: () => !this.view?.visible || !vscode.window.state.focused,
        // The extension host cannot play audio, so the page plays the file from its own build folder.
        playSound: (file, volume) => void this.view?.webview.postMessage({ codesideSound: file, volume }),
      },
    })
    const themeListener = vscode.window.onDidChangeActiveColorTheme(() => hub.themeChanged())
    const dockListener = vscode.workspace.onDidChangeConfiguration((change) => {
      if (change.affectsConfiguration('codeside.dockSide') || change.affectsConfiguration('workbench.sideBar.location')) hub.dockChanged()
      if (change.affectsConfiguration('editor.fontSize') || change.affectsConfiguration('editor.fontFamily')) hub.fontChanged()
      if (change.affectsConfiguration('codeside.claudePath')) {
        hub.executableChanged(vscode.workspace.getConfiguration('codeside').get<string>('claudePath') || '')
      }
    })
    // The chip next to the input field follows the editor, after 150 ms of quiet: dragging a selection
    // over forty lines would otherwise be forty messages.
    let settle: ReturnType<typeof setTimeout> | undefined
    const editorMoved = (): void => {
      if (settle) clearTimeout(settle)
      settle = setTimeout(() => hub.editorChanged(), 150)
    }
    const editorListeners = [
      vscode.window.onDidChangeActiveTextEditor(editorMoved),
      vscode.window.onDidChangeTextEditorSelection(editorMoved),
    ]
    this.context.subscriptions.push(themeListener, dockListener, ...editorListeners, { dispose: () => clearTimeout(settle) })
    return hub
  }

  dispose(): void {
    this.hub?.dispose()
  }

  /**
   * "Send Selection to Codeside": a reference to the selected lines goes into the input field as a chip,
   * `@src/file.ts (L12:5-L18:30)`, so the agent reads the real file around them.
   */
  /** One of the panel's keys, pressed while the panel has the focus. */
  /** The status bar's click: the panel, on the tab that waits for the person if there is one. */
  async focusWaiting(): Promise<void> {
    const focus = this.statusBar.focus
    await vscode.commands.executeCommand(`${PanelViewProvider.viewId}.focus`)
    if (focus) this.hub?.showTab(focus)
  }

  /** "Add to Codeside" on the explorer's selection or an editor's tab: each file or folder as a chip. */
  async addToChat(uri?: vscode.Uri, uris?: vscode.Uri[]): Promise<void> {
    const active = vscode.window.activeTextEditor?.document.uri
    const picked = (uris?.length ? uris : uri ? [uri] : active ? [active] : []).filter((one) => one.scheme === 'file')
    if (picked.length === 0) return
    await vscode.commands.executeCommand(`${PanelViewProvider.viewId}.focus`)
    this.hub?.addPaths(picked.map((one) => one.fsPath))
  }

  /** "Fix with Codeside": the problems, as the light bulb handed them over, in the input field. */
  async fixProblems(uri: vscode.Uri, problems: Problem[]): Promise<void> {
    if (uri?.scheme !== 'file' || !Array.isArray(problems)) return
    await vscode.commands.executeCommand(`${PanelViewProvider.viewId}.focus`)
    this.hub?.sendProblems(uri.fsPath, problems)
  }

  /** "Send Terminal Selection to Codeside": the selected lines of the terminal, as a code block in the field. */
  async sendTerminalSelection(): Promise<void> {
    const selection = await terminalSelection()
    if (!selection?.trim()) return
    await vscode.commands.executeCommand(`${PanelViewProvider.viewId}.focus`)
    this.hub?.sendTerminalText(selection)
  }

  panelKey(command: PanelKeyName): void {
    this.hub?.panelKey(command)
  }

  async sendSelection(): Promise<void> {
    const editor = vscode.window.activeTextEditor
    if (!editor || editor.document.uri.scheme !== 'file') return
    const selection = editor.selection
    // Selections end on column 0 of the next line when whole lines are picked; count up to the last real line.
    const endLine = selection.end.character === 0 && selection.end.line > selection.start.line
      ? selection.end.line - 1
      : selection.end.line
    const wholeLines = selection.isEmpty || (selection.start.character === 0 && selection.end.character === 0)
    // Show the panel first, so the page is there to take the chip.
    await vscode.commands.executeCommand(`${PanelViewProvider.viewId}.focus`)
    this.hub?.sendSelection({
      path: projectPath(editor.document.uri),
      startLine: selection.start.line + 1,
      startColumn: selection.start.character + 1,
      endLine: endLine + 1,
      endColumn: selection.isEmpty ? 1 : selection.end.character + 1,
      wholeLines,
    })
  }

  private async openFile(filePath: string, line?: number, column?: number, endLine?: number, endColumn?: number): Promise<void> {
    const root = vscode.workspace.workspaceFolders?.[0]?.uri
    const uri = filePath.startsWith('/') || /^[a-zA-Z]:[\\/]/.test(filePath) || !root
      ? vscode.Uri.file(filePath)
      : vscode.Uri.joinPath(root, filePath)
    const stat = await vscode.workspace.fs.stat(uri).then(
      (found) => found,
      () => undefined,
    )
    if (!stat || stat.type & vscode.FileType.Directory) {
      await vscode.commands.executeCommand('revealInExplorer', uri)
      return
    }
    const at = (lineAt: number | undefined, columnAt: number | undefined) =>
      new vscode.Position(Math.max((lineAt ?? 1) - 1, 0), Math.max((columnAt ?? 1) - 1, 0))
    const start = at(line, column)
    const end = endLine ? at(endLine, endColumn) : start
    try {
      await vscode.window.showTextDocument(uri, { selection: new vscode.Range(start, end), preview: true })
    } catch {
      // Not text (an image, a binary): the editor VSCode picks for it.
      await vscode.commands.executeCommand('vscode.open', uri, { preview: true })
    }
  }

  private renderHtml(webview: vscode.Webview, dist: vscode.Uri): string {
    const indexPath = vscode.Uri.joinPath(dist, 'index.html').fsPath
    if (!fs.existsSync(indexPath)) {
      return `<!doctype html><body style="font-family:sans-serif;padding:1em">
        The interface is not built yet. Run <code>pnpm build</code> in the project folder, then reload.</body>`
    }

    const base = webview.asWebviewUri(dist).toString() + '/'
    const csp = [
      `default-src 'none'`,
      `script-src ${webview.cspSource}`,
      `style-src ${webview.cspSource} 'unsafe-inline'`,
      `font-src ${webview.cspSource}`,
      `img-src ${webview.cspSource} data: blob:`,
      `media-src ${webview.cspSource} data: blob:`,
      `connect-src ${webview.cspSource}`,
    ].join('; ')

    return fs
      .readFileSync(indexPath, 'utf8')
      // Every relative path in the built page (./assets/...) resolves against the build folder.
      // The style undoes the 20px side padding of VSCode's default webview styles.
      .replace('<head>', `<head>\n    <base href="${base}">\n    <meta http-equiv="Content-Security-Policy" content="${csp}">\n    <style>body { padding: 0; }</style>`)
      // VSCode serves webview files without CORS headers; module scripts must not ask for them.
      .replace(/ crossorigin/g, '')
  }
}

/**
 * Which side the panel stands on. VSCode does not tell a view where it is placed, so `auto` takes it to be
 * in the primary side bar, wherever that is set to stand; the setting says otherwise for a panel moved away.
 */
const dockSide = (): 'left' | 'right' | 'bottom' => {
  const chosen = vscode.workspace.getConfiguration('codeside').get<string>('dockSide')
  if (chosen === 'left' || chosen === 'right' || chosen === 'bottom') return chosen
  return vscode.workspace.getConfiguration('workbench').get<string>('sideBar.location') === 'right' ? 'right' : 'left'
}
