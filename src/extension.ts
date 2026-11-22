import * as vscode from 'vscode'
import { PANEL_KEYS, PanelViewProvider } from './PanelViewProvider'
import { FIX_COMMAND, ProblemActions } from './ProblemActions'
import { FOCUS_COMMAND } from './StatusBar'
import type { Problem } from './core/Problems'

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
    vscode.commands.registerCommand('codeside.sendTerminalSelection', () => provider.sendTerminalSelection()),
    vscode.commands.registerCommand('codeside.addToChat', (uri?: vscode.Uri, uris?: vscode.Uri[]) => provider.addToChat(uri, uris)),
    vscode.commands.registerCommand(FIX_COMMAND, (uri: vscode.Uri, problems: Problem[]) => provider.fixProblems(uri, problems)),
    vscode.languages.registerCodeActionsProvider({ scheme: 'file' }, new ProblemActions(), { providedCodeActionKinds: ProblemActions.kinds }),
    vscode.commands.registerCommand(FOCUS_COMMAND, () => provider.focusWaiting()),
    // The panel's own keys: bound in package.json while the panel has the focus; the page knows what each does.
    ...PANEL_KEYS.map((command) => vscode.commands.registerCommand(`codeside.${command}`, () => provider.panelKey(command))),
    provider,
  )

  log.appendLine('Codeside activated')
}

export function deactivate(): void {}
