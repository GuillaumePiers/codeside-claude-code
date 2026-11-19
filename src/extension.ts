import * as vscode from 'vscode'
import { LookoutViewProvider } from './LookoutViewProvider'

/**
 * Entry point. VSCode calls activate() the first time the Lookout panel is opened
 * (VSCode infers that activation event from the view declared in package.json).
 */
export function activate(context: vscode.ExtensionContext): void {
  const log = vscode.window.createOutputChannel('Lookout')
  context.subscriptions.push(log)

  const provider = new LookoutViewProvider(context.extensionUri, log)
  context.subscriptions.push(
    vscode.window.registerWebviewViewProvider(LookoutViewProvider.viewId, provider, {
      // Keep the page alive while the panel is hidden, so a running conversation is not lost.
      webviewOptions: { retainContextWhenHidden: true },
    }),
    vscode.commands.registerCommand('lookout.showLog', () => log.show()),
  )

  log.appendLine('Lookout activated')
}

export function deactivate(): void {}
