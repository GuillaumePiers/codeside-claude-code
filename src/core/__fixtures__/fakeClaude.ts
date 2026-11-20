import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

/** The fake CLI (fake-claude.mjs), made executable: git does not always keep the bit. */
export const fakeClaude = (): string => {
  const script = path.join(__dirname, 'fake-claude.mjs')
  fs.chmodSync(script, 0o755)
  return script
}

/** A fresh empty folder under the system's temp dir. */
export const tempDir = (prefix = 'codeside-'): string => fs.mkdtempSync(path.join(os.tmpdir(), prefix))

/** Resolves when `check` returns something, or rejects after `timeoutMs`. */
export const waitFor = async <T>(check: () => T | undefined, timeoutMs = 5_000): Promise<T> => {
  const start = Date.now()
  for (;;) {
    const found = check()
    if (found !== undefined) return found
    if (Date.now() - start > timeoutMs) throw new Error('waitFor: timed out')
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

/** Writes a transcript as the CLI keeps it: one JSON object per line. */
export const writeJsonl = (file: string, lines: unknown[]): void => {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, lines.map((line) => JSON.stringify(line)).join('\n') + '\n')
}
