import { randomUUID } from 'node:crypto'
import * as vscode from 'vscode'

/**
 * The active terminal's selection. VSCode's API does not hand it over (no `Terminal.selection` in 1.95): it is
 * copied through the clipboard, whose text is put back afterwards - anything but text on it is lost. A marker
 * written first tells "nothing selected" from a selection equal to what the clipboard already held.
 */
export const terminalSelection = async (): Promise<string | undefined> => {
  const clipboard = vscode.env.clipboard
  const before = await clipboard.readText()
  const marker = `codeside-${randomUUID()}`
  await clipboard.writeText(marker)
  try {
    await vscode.commands.executeCommand('workbench.action.terminal.copySelection')
    const copied = await clipboard.readText()
    return copied === marker ? undefined : copied
  } finally {
    await clipboard.writeText(before)
  }
}
