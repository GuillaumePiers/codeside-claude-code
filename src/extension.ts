import * as vscode from 'vscode'
import { PanelViewProvider } from './PanelViewProvider'

/**
 * Entry point. VSCode calls activate() the first time the CC Panel view is opened
 * (VSCode infers that activation event from the view declared in package.json).
 */
export function activate(context: vscode.ExtensionContext): void {
  const log = vscode.window.createOutputChannel('CC Panel')
  context.subscriptions.push(log)

  const provider = new PanelViewProvider(context, log)
  context.subscriptions.push(
    vscode.window.registerWebviewViewProvider(PanelViewProvider.viewId, provider, {
      // Keep the page alive while the panel is hidden, so a running conversation is not lost.
      webviewOptions: { retainContextWhenHidden: true },
    }),
    vscode.commands.registerCommand('ccPanel.showLog', () => log.show()),
    vscode.commands.registerCommand('ccPanel.sendSelection', () => provider.sendSelection()),
    provider,
  )

  log.appendLine('CC Panel activated')
}

export function deactivate(): void {}
