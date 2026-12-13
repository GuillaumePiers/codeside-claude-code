import { execFile } from 'node:child_process'
import * as fs from 'node:fs'
import * as path from 'node:path'
import { cliLaunch } from './CliLaunch'
import { claudeHome } from './History'
import { shellWord } from '../../webview/src/shellWords'

/**
 * The menu's plugins screen: every operation is a `claude plugin` subcommand, and its answer goes back
 * to the page as `plugins`, `marketplaces` or `pluginActionResult` (see webview/src/protocol.ts).
 */
export interface PluginsOptions {
  executable: () => string
  cwd: string
  post: (message: unknown) => void
  log: (line: string) => void
  /** How many plugins are enabled, each time the list is read - for the statistics. */
  onInstalled?: (enabled: number) => void
}

interface RunResult {
  ok: boolean
  stdout: string
  stderr: string
}

/** The catalogue with --available runs to several megabytes, past execFile's default buffer. */
const MAX_BUFFER = 64 * 1024 * 1024
/** Installing clones a repository: much slower than reading the lists. */
const LIST_TIMEOUT = 60_000
const ACTION_TIMEOUT = 300_000

const text = (value: unknown): string => (typeof value === 'string' ? value : '')

/** `unique_installs` by plugin id, from the CLI's own catalogue cache; empty when it cannot be read. */
const installCounts = (): Map<string, number> => {
  try {
    const cache = JSON.parse(fs.readFileSync(path.join(claudeHome(), 'plugins', 'plugin-catalog-cache.json'), 'utf8')) as {
      catalog?: { plugins?: Record<string, { unique_installs?: unknown }> }
    }
    const counts = new Map<string, number>()
    for (const [id, entry] of Object.entries(cache.catalog?.plugins ?? {})) {
      if (typeof entry.unique_installs === 'number') counts.set(id, entry.unique_installs)
    }
    return counts
  } catch {
    return new Map()
  }
}

export class Plugins {
  constructor(private readonly options: PluginsOptions) {}

  private run(args: string[], timeout: number): Promise<RunResult> {
    const launch = cliLaunch(this.options.executable(), ['plugin', ...args])
    return new Promise((resolve) => {
      execFile(
        launch.file,
        launch.args,
        { cwd: this.options.cwd, timeout, maxBuffer: MAX_BUFFER },
        (error, stdout, stderr) => {
          if (error) this.options.log(`claude plugin ${args.join(' ')}: ${error.message}`)
          resolve({ ok: !error, stdout: String(stdout), stderr: String(stderr) })
        },
      )
    })
  }

  async list(): Promise<void> {
    const result = await this.run(['list', '--json', '--available'], LIST_TIMEOUT)
    try {
      const data = JSON.parse(result.stdout) as { installed?: unknown[]; available?: unknown[] }
      const counts = installCounts()
      const installed = (data.installed ?? []).map((entry) => {
        const plugin = entry as Record<string, unknown>
        return {
          id: text(plugin.id),
          version: text(plugin.version),
          scope: text(plugin.scope),
          enabled: plugin.enabled !== false,
        }
      })
      const available = (data.available ?? []).map((entry) => {
        const plugin = entry as Record<string, unknown>
        const id = text(plugin.pluginId)
        return {
          id,
          name: text(plugin.name),
          description: text(plugin.description),
          marketplace: text(plugin.marketplaceName),
          installCount: counts.get(id) ?? 0,
        }
      })
      this.options.onInstalled?.(installed.filter((plugin) => plugin.enabled).length)
      this.options.post({ type: 'plugins', installed, available })
    } catch {
      this.options.post({ type: 'pluginActionResult', ok: false, message: this.failure(result) })
    }
  }

  async marketplaces(): Promise<void> {
    const result = await this.run(['marketplace', 'list', '--json'], LIST_TIMEOUT)
    try {
      const data = JSON.parse(result.stdout) as Record<string, unknown>[]
      const marketplaces = data.map((entry) => ({
        name: text(entry.name),
        source: text(entry.repo) || text(entry.url) || text(entry.path) || text(entry.source),
      }))
      this.options.post({ type: 'marketplaces', marketplaces })
    } catch {
      this.options.post({ type: 'pluginActionResult', ok: false, message: this.failure(result) })
    }
  }

  /**
   * Install, uninstall, enable or disable. No -y: a plugin installed by running a command its
   * marketplace declares is refused with the CLI's message rather than run unseen.
   */
  async pluginAction(action: 'install' | 'uninstall' | 'enable' | 'disable', plugin: string): Promise<void> {
    await this.action([action, plugin])
    await this.list()
  }

  async marketplaceAction(action: 'add' | 'remove', target: string): Promise<void> {
    await this.action(['marketplace', action, target])
    await Promise.all([this.marketplaces(), this.list()])
  }

  private async action(args: string[]): Promise<void> {
    if (!args[args.length - 1]) {
      this.options.post({ type: 'pluginActionResult', ok: false, message: shellWord('pluginNothing') })
      return
    }
    const result = await this.run(args, ACTION_TIMEOUT)
    const message = result.ok ? (result.stdout.trim() || result.stderr.trim()) : this.failure(result)
    this.options.post({ type: 'pluginActionResult', ok: result.ok, message })
  }

  private failure(result: RunResult): string {
    return result.stderr.trim() || result.stdout.trim() || shellWord('cliSilent')
  }
}
