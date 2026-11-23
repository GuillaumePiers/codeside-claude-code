import * as fs from 'node:fs'
import * as path from 'node:path'

/**
 * The project's file list for the "@" hint in the input field: a plain walk of the disk, as the terminal
 * sees it. Ported from ClaudeFileSearch.kt. Folders end with "/". The hint filters on the page's side,
 * so a large repository is cut rather than walked whole.
 */
const EXCLUDED = new Set([
  '.git', '.idea', '.gradle', 'node_modules', 'dist', 'build', 'out',
  'target', '.next', '.turbo', 'coverage', '.venv', 'venv', '__pycache__',
])
export const FILES_LIMIT = 4000
const MAX_DEPTH = 14

export const listProjectFiles = async (root: string): Promise<string[]> => {
  const found: string[] = []
  const walk = async (dir: string, depth: number): Promise<void> => {
    if (depth > MAX_DEPTH || found.length >= FILES_LIMIT) return
    let entries: fs.Dirent[]
    try {
      entries = await fs.promises.readdir(dir, { withFileTypes: true })
    } catch {
      return
    }
    entries.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    for (const entry of entries) {
      if (found.length >= FILES_LIMIT) return
      const full = path.join(dir, entry.name)
      const relative = path.relative(root, full).split(path.sep).join('/')
      if (entry.isDirectory()) {
        if (EXCLUDED.has(entry.name) || entry.name.startsWith('.')) continue
        found.push(`${relative}/`)
        await walk(full, depth + 1)
      } else if (entry.isSymbolicLink() && (await fs.promises.stat(full).then((stat) => stat.isDirectory(), () => false))) {
        // Named, not walked: a link may lead back up the tree, or into what the walk reaches anyway.
        if (!EXCLUDED.has(entry.name) && !entry.name.startsWith('.')) found.push(`${relative}/`)
      } else {
        found.push(relative)
      }
    }
  }
  await walk(root, 1)
  return found
}
