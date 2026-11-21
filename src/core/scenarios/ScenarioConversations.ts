import * as fs from 'node:fs'
import * as path from 'node:path'
import { projectKey } from './RunStore'

const LIMIT = 4_000

/**
 * The conversations scenario runs held, which the history and the search leave out: a night of runs is a
 * dozen conversations nobody held, and on a project run nightly they are more than half of everything there
 * is. Ported from ScenarioConversations.kt: a book of ids per project, filled from the past runs the first
 * time. A book that cannot be read hides nothing rather than guessing.
 */
export class ScenarioConversations {
  private readonly file: string

  constructor(root: string, workingDirectory: string | undefined, private readonly past: () => string[]) {
    this.file = path.join(root, 'scenario-conversations', projectKey(workingDirectory), 'conversations.json')
  }

  all(): Set<string> {
    return new Set(this.known() ?? [])
  }

  note(id: string): void {
    if (!id.trim()) return
    const known = this.known()
    if (known && !known.includes(id)) this.write([...known, id])
  }

  release(id: string): void {
    if (!id.trim()) return
    const known = this.known()
    if (known?.includes(id)) this.write(known.filter((other) => other !== id))
  }

  private known(): string[] | undefined {
    let text: string
    try {
      text = fs.readFileSync(this.file, 'utf8')
    } catch {
      if (fs.existsSync(this.file)) return undefined
      const found = this.past()
      return found.length > 0 ? this.write(found) : []
    }
    try {
      const ids = (JSON.parse(text) as { ids?: unknown }).ids
      return Array.isArray(ids) ? ids.filter((id): id is string => typeof id === 'string') : undefined
    } catch {
      return undefined
    }
  }

  private write(ids: string[]): string[] {
    const kept = [...new Set(ids)].slice(-LIMIT)
    try {
      fs.mkdirSync(path.dirname(this.file), { recursive: true })
      const part = `${this.file}.part`
      fs.writeFileSync(part, JSON.stringify({ ids: kept }))
      fs.renameSync(part, this.file)
    } catch {
      // Kept in memory for this answer; the next one reads the disk again.
    }
    return kept
  }
}
