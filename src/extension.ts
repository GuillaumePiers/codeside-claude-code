import * as vscode from 'vscode'
import { PanelViewProvider } from './PanelViewProvider'

/**
 * Entry point. VSCode calls activate() the first time the Codeside view is opened
 * (VSCode infers that activation event from the view declared in package.json).
 */
export function activate(context: vscode.ExtensionContext): void {
  const log = vscode.window.createOutputChannel('Codeside')
  context.subscriptions.push(log)

  const provider = new PanelViewProvider(context, log)
  context.subscriptions.push(
    vscode.window.registerWebviewViewProvider(PanelViewProvider.viewId, provider, {
      // Keep the page alive while the panel is hidden, so a running conversation is not lost.
      webviewOptions: { retainContextWhenHidden: true },
    }),
    vscode.commands.registerCommand('codeside.showLog', () => log.show()),
    vscode.commands.registerCommand('codeside.sendSelection', () => provider.sendSelection()),
    provider,
  )

  log.appendLine('Codeside activated')
}

export function deactivate(): void {}
