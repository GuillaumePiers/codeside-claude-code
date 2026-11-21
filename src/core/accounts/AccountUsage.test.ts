import * as fs from 'node:fs'
import * as path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { runCli } from '../CliHelp'
import { fakeClaude, tempDir, waitFor } from '../__fixtures__/fakeClaude'
import { Accounts } from './Accounts'
import { AccountUsage } from './AccountUsage'

type Message = Record<string, unknown>

describe('AccountUsage', () => {
  let home: string
  let directory: string
  let accounts: Accounts
  let posted: Message[]
  let usage: AccountUsage
  const saved = { config: process.env.CLAUDE_CONFIG_DIR, home: process.env.FAKE_CLAUDE_HOME }

  beforeEach(() => {
    home = tempDir()
    directory = path.join(home, 'codeside')
    process.env.CLAUDE_CONFIG_DIR = home
    process.env.FAKE_CLAUDE_HOME = home
    accounts = new Accounts({ directory, executable: fakeClaude, cwd: home, home })
    posted = []
  })

  afterEach(() => {
    usage?.dispose()
    for (const [key, value] of [['CLAUDE_CONFIG_DIR', saved.config], ['FAKE_CLAUDE_HOME', saved.home]] as const) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    fs.rmSync(home, { recursive: true, force: true })
  })

  const make = (gapMs = 15_000, retryMs = 5_000): AccountUsage =>
    (usage = new AccountUsage({ accounts, directory, executable: fakeClaude, cwd: home, home, post: (m) => posted.push(m as Message), log: () => {}, gapMs, retryMs }))

  const addAccount = async (): Promise<string> => {
    const pending = accounts.beginSignIn()!
    await runCli(fakeClaude(), ['auth', 'login'], home, '', 10_000, accounts.variables(pending.id))
    const landing = await accounts.completeSignIn(pending)
    return landing.landed === 'yes' ? landing.account.id : ''
  }

  it('asks each account in a config directory of its own, and files the figures under it', async () => {
    const id = await addAccount()
    make()
    usage.request('')
    usage.request(id)
    await waitFor(() => (posted.length === 2 ? true : undefined), 10_000)
    expect(posted.find((m) => m.account === '')).toMatchObject({ type: 'usage', account: '', session: { percent: 42, resets: '2026-11-20T00:00:00Z' } })
    expect(posted.find((m) => m.account === id)).toMatchObject({ session: { percent: 77 }, week: { percent: 12 } })
    expect(fs.existsSync(path.join(directory, 'usage', 'default'))).toBe(true)
    expect(fs.existsSync(path.join(directory, 'usage', id))).toBe(true)
    expect(usage.fresh(id, 60_000)).toBe(true)

    usage.forget(id)
    expect(fs.existsSync(path.join(directory, 'usage', id))).toBe(false)
    expect(usage.fresh(id, 60_000)).toBe(false)
  })

  it('puts a second question inside the gap off to its end, rather than dropping it', async () => {
    make(400)
    usage.request('')
    await waitFor(() => (posted.length === 1 ? true : undefined), 10_000)
    const first = Date.now()
    usage.request('')
    await waitFor(() => (posted.length === 2 ? true : undefined), 10_000)
    expect(Date.now() - first).toBeGreaterThanOrEqual(100)
  })

  it('says nothing for an account with no figures to give, after a few spaced tries', async () => {
    fs.writeFileSync(path.join(home, 'default-signed-out'), '')
    make(10, 20)
    usage.request('')
    await new Promise((resolve) => setTimeout(resolve, 1_500))
    expect(posted).toEqual([])
  })

  it('sweeps what a CLI left half-done in its folders, and only that', () => {
    make()
    const folder = path.join(directory, 'usage', 'default')
    const clone = path.join(folder, 'plugins', 'marketplaces', 'temp_git_1_abc')
    const kept = path.join(folder, 'plugins', 'marketplaces', 'official')
    const config = path.join(folder, '.claude.json.tmp.123')
    const question = path.join(directory, 'identity', 's-old')
    for (const dir of [clone, kept, question]) fs.mkdirSync(dir, { recursive: true })
    fs.writeFileSync(config, '{')
    const long = new Date(Date.now() - 20 * 60_000)
    for (const file of [clone, kept, config, question]) fs.utimesSync(file, long, long)

    usage.sweepLeftovers()
    expect([clone, config, question].map((file) => fs.existsSync(file))).toEqual([false, false, false])
    expect(fs.existsSync(kept)).toBe(true)
  })
})
