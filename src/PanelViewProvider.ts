import * as fs from 'node:fs'
import * as vscode from 'vscode'
import { SessionHub } from './core/SessionHub'

/**
 * Hosts the original React interface (built into webview/dist) inside a VSCode side panel and
 * connects it to the SessionHub, which runs the `claude` CLI.
 */
const SETTINGS_KEY = 'ccPanel.settings'

export class PanelViewProvider implements vscode.WebviewViewProvider {
  static readonly viewId = 'ccPanel.panel'

  private hub?: SessionHub

  constructor(
    private readonly context: vscode.ExtensionContext,
    private readonly log: vscode.OutputChannel,
  ) {}

  resolveWebviewView(view: vscode.WebviewView): void {
    const dist = vscode.Uri.joinPath(this.context.extensionUri, 'webview', 'dist')

    view.webview.options = {
      enableScripts: true,
      // The page may only load files from its own build folder.
      localResourceRoots: [dist],
    }
    view.webview.html = this.renderHtml(view.webview, dist)

    this.hub?.dispose()
    const hub = new SessionHub({
      cwd: vscode.workspace.workspaceFolders?.[0]?.uri.fsPath ?? process.cwd(),
      executable: vscode.workspace.getConfiguration('ccPanel').get<string>('claudePath') || 'claude',
      version: String(this.context.extension.packageJSON.version ?? ''),
      post: (message) => void view.webview.postMessage(message),
      log: (line) => this.log.appendLine(line),
      // Settings follow the person across projects, as they did in the JetBrains plugin.
      store: {
        get: () => this.context.globalState.get(SETTINGS_KEY),
        set: (value) => void this.context.globalState.update(SETTINGS_KEY, value),
      },
      editor: {
        isDark: () =>
          vscode.window.activeColorTheme.kind === vscode.ColorThemeKind.Dark ||
          vscode.window.activeColorTheme.kind === vscode.ColorThemeKind.HighContrast,
        language: () => vscode.env.language,
        monoFamily: () =>
          (vscode.workspace.getConfiguration('editor').get<string>('fontFamily') ?? '')
            .split(',')[0]!
            .trim()
            .replace(/^['"]|['"]$/g, ''),
        openFile: (filePath, line, column) => void this.openFile(filePath, line, column),
        openExternal: (url) => void vscode.env.openExternal(vscode.Uri.parse(url)),
        clipboardWrite: (text) => void vscode.env.clipboard.writeText(text),
      },
    })
    this.hub = hub

    view.webview.onDidReceiveMessage((payload: unknown) => {
      try {
        hub.handle(typeof payload === 'string' ? JSON.parse(payload) : (payload as Record<string, unknown>))
      } catch (error) {
        this.log.appendLine(`unreadable message from the page: ${String(error)}`)
      }
    })
    const themeListener = vscode.window.onDidChangeActiveColorTheme(() => hub.themeChanged())
    view.onDidDispose(() => {
      themeListener.dispose()
      hub.dispose()
    })
  }

  dispose(): void {
    this.hub?.dispose()
  }

  private async openFile(filePath: string, line?: number, column?: number): Promise<void> {
    const root = vscode.workspace.workspaceFolders?.[0]?.uri
    const uri = filePath.startsWith('/') || /^[a-zA-Z]:[\\/]/.test(filePath) || !root
      ? vscode.Uri.file(filePath)
      : vscode.Uri.joinPath(root, filePath)
    try {
      const position = new vscode.Position(Math.max((line ?? 1) - 1, 0), Math.max((column ?? 1) - 1, 0))
      await vscode.window.showTextDocument(uri, { selection: new vscode.Range(position, position), preview: true })
    } catch {
      // A folder, or a file that is gone: reveal it in the explorer instead.
      await vscode.commands.executeCommand('revealInExplorer', uri)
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
      .replace('<head>', `<head>\n    <base href="${base}">\n    <meta http-equiv="Content-Security-Policy" content="${csp}">`)
      // VSCode serves webview files without CORS headers; module scripts must not ask for them.
      .replace(/ crossorigin/g, '')
  }
}
