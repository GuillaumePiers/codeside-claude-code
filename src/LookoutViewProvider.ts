import { execFile } from 'node:child_process'
import * as fs from 'node:fs'
import * as vscode from 'vscode'

/**
 * Hosts the original React interface (built into webview/dist) inside a VSCode side panel.
 *
 * For now it only proves the channel works in both directions: every message from the page is
 * written to the "Lookout" output channel, and on the page's 'ready' the extension checks that the
 * `claude` CLI answers. Starting real conversations is the next step (see docs/inventaire.md, P1).
 */
export class LookoutViewProvider implements vscode.WebviewViewProvider {
  static readonly viewId = 'lookout.panel'

  private view?: vscode.WebviewView

  constructor(
    private readonly extensionUri: vscode.Uri,
    private readonly log: vscode.OutputChannel,
  ) {}

  resolveWebviewView(view: vscode.WebviewView): void {
    this.view = view
    const dist = vscode.Uri.joinPath(this.extensionUri, 'webview', 'dist')

    view.webview.options = {
      enableScripts: true,
      // The page may only load files from its own build folder.
      localResourceRoots: [dist],
    }
    view.webview.html = this.renderHtml(view.webview, dist)

    view.webview.onDidReceiveMessage((payload: unknown) => this.onMessage(payload))
  }

  /** The page sends JSON strings, as it did to the JetBrains shell. */
  private onMessage(payload: unknown): void {
    let message: { type?: string }
    try {
      message = typeof payload === 'string' ? JSON.parse(payload) : (payload as { type?: string })
    } catch {
      this.log.appendLine(`unreadable message: ${String(payload)}`)
      return
    }

    this.log.appendLine(`page -> extension: ${JSON.stringify(message).slice(0, 500)}`)

    if (message.type === 'ready') this.checkClaude()
  }

  /** Runs `claude --version` to confirm the CLI is installed and reachable from VSCode. */
  private checkClaude(): void {
    execFile('claude', ['--version'], { timeout: 15_000 }, (error, stdout) => {
      if (error) {
        this.log.appendLine(`claude CLI not found: ${error.message}`)
        void vscode.window.showWarningMessage(
          'Lookout: the `claude` command was not found. Install Claude Code and make sure it is on your PATH.',
        )
        return
      }
      this.log.appendLine(`claude CLI found: ${stdout.trim()}`)
    })
  }

  /** Sends one message (or a batch) to the page, in the format the original shell used. */
  post(message: unknown): void {
    void this.view?.webview.postMessage(message)
  }

  private renderHtml(webview: vscode.Webview, dist: vscode.Uri): string {
    const indexPath = vscode.Uri.joinPath(dist, 'index.html').fsPath
    if (!fs.existsSync(indexPath)) {
      return `<!doctype html><body style="font-family:sans-serif;padding:1em">
        The interface is not built yet. Run <code>npm run build</code> in the project folder, then reload.</body>`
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
