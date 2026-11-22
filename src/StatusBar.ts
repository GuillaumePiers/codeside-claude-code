import * as vscode from 'vscode'
import type { StatusSummary } from './core/StatusSummary'

export const FOCUS_COMMAND = 'codeside.focusWaiting'

/** The status bar item: what the panel's tabs are doing, for whoever is not looking at it (see StatusSummary.ts). */
export class StatusBar implements vscode.Disposable {
  private readonly item = vscode.window.createStatusBarItem('codeside.status', vscode.StatusBarAlignment.Left, 100)
  private summary?: StatusSummary
  private readonly watch = vscode.workspace.onDidChangeConfiguration((event) => {
    if (event.affectsConfiguration('codeside.statusBar')) this.draw()
  })

  constructor() {
    this.item.name = 'Codeside'
    this.item.command = FOCUS_COMMAND
  }

  /** The tab a click should put on screen. */
  get focus(): string | undefined {
    return this.summary?.focus
  }

  show(summary: StatusSummary | undefined): void {
    this.summary = summary
    this.draw()
  }

  private draw(): void {
    const summary = this.summary
    if (!summary || !vscode.workspace.getConfiguration('codeside').get<boolean>('statusBar', true)) {
      this.item.hide()
      return
    }
    this.item.text = summary.text
    this.item.tooltip = summary.tooltip
    this.item.backgroundColor = summary.kind === 'waiting' ? new vscode.ThemeColor('statusBarItem.warningBackground') : undefined
    this.item.show()
  }

  dispose(): void {
    this.watch.dispose()
    this.item.dispose()
  }
}
