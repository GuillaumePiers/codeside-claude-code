import * as path from 'node:path'
import * as vscode from 'vscode'

const SCHEME = 'codeside-before'
const KEPT = 20

/**
 * The left side of a turn's diff: the file as it read before the turn, served read-only from memory. The right
 * side is the file itself, so the diff can be edited where it stands.
 */
export class TurnDiffs implements vscode.TextDocumentContentProvider, vscode.Disposable {
  private readonly texts = new Map<string, string>()
  private count = 0
  private readonly registration = vscode.workspace.registerTextDocumentContentProvider(SCHEME, this)

  provideTextDocumentContent(uri: vscode.Uri): string {
    return this.texts.get(uri.toString()) ?? ''
  }

  async open(file: string, before: string, exists: boolean): Promise<void> {
    const left = this.keep(file, before)
    const right = exists ? vscode.Uri.file(file) : this.keep(file, '')
    const name = path.basename(file)
    await vscode.commands.executeCommand('vscode.diff', left, right, `${name} (before the turn ↔ ${exists ? 'now' : 'removed'})`, { preview: true })
  }

  private keep(file: string, text: string): vscode.Uri {
    // A new query each time: VSCode caches a virtual document by its URI.
    const uri = vscode.Uri.from({ scheme: SCHEME, path: vscode.Uri.file(file).path, query: String(++this.count) })
    this.texts.set(uri.toString(), text)
    for (const key of this.texts.keys()) {
      if (this.texts.size <= KEPT) break
      this.texts.delete(key)
    }
    return uri
  }

  dispose(): void {
    this.registration.dispose()
    this.texts.clear()
  }
}
