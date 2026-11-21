import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { ClaudeProcess } from '../ClaudeProcess'
import { parseUsage } from '../Usage'
import { probeEnvironmentFor } from './AccountEnv'
import type { Accounts } from './Accounts'

/** Not more often than this per account: the usage endpoint turns a caller away after a few questions in a row. */
const GAP_MS = 15_000
const ANSWER_TIMEOUT_MS = 15_000
const RETRIES = 2
/** What our probe folders may hold of a CLI's unfinished work, swept once it is this old. */
const LEFTOVER_AGE_MS = 10 * 60_000
const SWEEP_EVERY_MS = 10 * 60_000

export interface AccountUsageOptions {
  accounts: Accounts
  /** `~/.codeside`: the probe folders live in `usage/` and `identity/` under it. */
  directory: string
  executable: () => string
  cwd: string
  home?: string
  post: (message: unknown) => void
  log: (line: string) => void
  gapMs?: number
  retryMs?: number
}

/**
 * Each account's subscription windows, asked of that account alone. Ported from AccountUsage.kt and
 * UsageProbes.kt.
 *
 * The CLI caches the last figures it fetched in `~/.claude.json`, stamped with whoever that shared file
 * names, and answers out of that cache whenever a fetch fails - so a process of any account may answer
 * with another one's figures. The question is therefore put in a config directory of the account's own
 * (`usage/<id>`): there is nothing there to borrow, and the answer is that account's or an honest blank.
 * Only a question runs this way, never a conversation.
 */
export class AccountUsage {
  private readonly askedAt = new Map<string, number>()
  private readonly answeredAt = new Map<string, number>()
  private readonly waiting = new Map<string, NodeJS.Timeout>()
  private lastSweep = 0
  private disposed = false

  constructor(private readonly options: AccountUsageOptions) {}

  /** Whether [id]'s figures were answered within [ms]. */
  fresh(id: string, ms: number, now = Date.now()): boolean {
    const at = this.answeredAt.get(id)
    return at !== undefined && now - at < ms
  }

  /** Ask for [id]'s figures; inside the gap the question is put off to its end rather than dropped. */
  request(id: string, attempt = 0): void {
    if (this.disposed || this.waiting.has(id)) return
    const now = Date.now()
    const gap = this.options.gapMs ?? GAP_MS
    const since = now - (this.askedAt.get(id) ?? Number.NEGATIVE_INFINITY)
    const wait = since < gap ? gap - since : 0
    if (wait > 0) {
      const timer = setTimeout(() => {
        this.waiting.delete(id)
        this.request(id, attempt)
      }, wait)
      timer.unref()
      this.waiting.set(id, timer)
      return
    }
    this.askedAt.set(id, now)
    void this.run(id, attempt)
  }

  dispose(): void {
    this.disposed = true
    for (const timer of this.waiting.values()) clearTimeout(timer)
    this.waiting.clear()
  }

  /** The account is gone: its folder and what was known about it go too. */
  forget(id: string): void {
    this.answeredAt.delete(id)
    fs.rmSync(this.folderOf(id), { recursive: true, force: true })
  }

  private folderOf(id: string): string {
    return path.join(this.options.directory, 'usage', id || 'default')
  }

  private async run(id: string, attempt: number): Promise<void> {
    this.sweepLeftovers()
    const answer = await this.probe(id).catch((error: unknown) => {
      this.options.log(`accounts: a usage question failed: ${String(error)}`)
      return undefined
    })
    if (this.disposed) return
    if (answer && answer.rate_limits && typeof answer.rate_limits === 'object') {
      this.answeredAt.set(id, Date.now())
      this.options.post({ type: 'usage', account: id, ...parseUsage(answer) })
      return
    }
    // Growing steps, never a burst: a burst is what gets a caller turned away and served borrowed figures.
    if (attempt >= RETRIES) return
    const timer = setTimeout(() => {
      this.waiting.delete(id)
      this.request(id, attempt + 1)
    }, (this.options.retryMs ?? 5_000) * (attempt + 1))
    timer.unref()
    this.waiting.set(id, timer)
  }

  private probe(id: string): Promise<Record<string, unknown> | undefined> {
    const storeDir = id === '' ? undefined : this.options.accounts.registry.account(id)?.storeDir
    if (id !== '' && (!storeDir || !fs.existsSync(storeDir))) return Promise.resolve(undefined)
    const folder = this.folderOf(id)
    fs.mkdirSync(folder, { recursive: true, mode: 0o700 })
    const environment = probeEnvironmentFor(storeDir, folder, this.options.home ?? os.homedir())
    if (!environment.ready) return Promise.resolve(undefined)
    return new Promise((resolve) => {
      const ping: ClaudeProcess = new ClaudeProcess({
        executable: this.options.executable(),
        cwd: this.options.cwd,
        ping: true,
        env: environment.variables,
        onEvent: (event) => {
          if (event.type === 'control_response') ping.handleControlResponse(event)
        },
        onStderr: () => {},
        onExit: () => resolve(undefined),
      })
      void ping.control('get_usage', {}, ANSWER_TIMEOUT_MS).then((answer) => {
        ping.finish()
        resolve(answer)
      })
    })
  }

  /**
   * What a CLI left half-done in our probe folders: clones under a temporary name, config files caught
   * mid-write, question folders that outlived their question. Only those names, only in our folders, only
   * once nothing could still be writing them; what the CLI finished is left alone.
   */
  sweepLeftovers(now = Date.now()): void {
    if (now - this.lastSweep < SWEEP_EVERY_MS) return
    this.lastSweep = now
    let removed = 0
    const old = (file: string): boolean => {
      try {
        return now - fs.lstatSync(file).mtimeMs > LEFTOVER_AGE_MS
      } catch {
        return false
      }
    }
    const remove = (file: string): void => {
      fs.rmSync(file, { recursive: true, force: true })
      removed += 1
    }
    const entries = (dir: string): string[] => {
      try {
        return fs.readdirSync(dir).map((name) => path.join(dir, name))
      } catch {
        return []
      }
    }
    for (const folder of entries(path.join(this.options.directory, 'usage'))) {
      for (const file of entries(folder)) if (path.basename(file).startsWith('.claude.json.tmp.') && old(file)) remove(file)
      for (const sub of ['marketplaces', 'cache']) {
        for (const file of entries(path.join(folder, 'plugins', sub))) if (path.basename(file).startsWith('temp_') && old(file)) remove(file)
      }
    }
    for (const folder of entries(path.join(this.options.directory, 'identity'))) if (old(folder)) remove(folder)
    if (removed > 0) this.options.log(`accounts: swept ${removed} leftovers of usage questions`)
  }
}
