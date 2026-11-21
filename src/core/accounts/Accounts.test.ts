import * as fs from 'node:fs'
import * as path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { runCli } from '../CliHelp'
import { fakeClaude, tempDir } from '../__fixtures__/fakeClaude'
import { Accounts, type AuthStatus, verdict } from './Accounts'

const status = (over: Partial<AuthStatus> = {}): AuthStatus => ({
  installed: true,
  loggedIn: true,
  method: 'claude.ai',
  email: 'a@b.c',
  plan: 'pro',
  projectsDirectory: '/home/a/.claude/projects',
  ...over,
})

describe('the isolation proof', () => {
  it('is supported only when the credential moved and the folder stayed', async () => {
    expect(await verdict(status(), status(), () => Promise.resolve(status({ loggedIn: false })))).toBe('supported')
    expect(await verdict(status(), status(), () => Promise.resolve(status()))).toBe('ignored')
    expect(await verdict(status(), status(), () => Promise.resolve(status({ loggedIn: false, projectsDirectory: '/elsewhere' })))).toBe('ignored')
    // Two absences compare equal: a CLI that does not report the folder proves nothing.
    expect(await verdict(status({ projectsDirectory: '' }), status({ projectsDirectory: '' }), () => Promise.resolve(status({ loggedIn: false, projectsDirectory: '' })))).toBe('ignored')
  })

  it('says why when there is nothing to prove', async () => {
    expect(await verdict(status({ loggedIn: false }), undefined, () => Promise.resolve(undefined))).toBe('not_signed_in')
    expect(await verdict(status({ method: 'api_key' }), status({ method: 'api_key' }), () => Promise.resolve(undefined))).toBe('api_key')
  })
})

describe('Accounts', () => {
  let home: string
  let accounts: Accounts
  const saved = { config: process.env.CLAUDE_CONFIG_DIR, home: process.env.FAKE_CLAUDE_HOME, as: process.env.FAKE_LOGIN_AS }

  beforeEach(() => {
    home = tempDir()
    process.env.CLAUDE_CONFIG_DIR = home
    process.env.FAKE_CLAUDE_HOME = home
    accounts = new Accounts({ directory: path.join(home, 'codeside'), executable: fakeClaude, cwd: home, home })
  })

  afterEach(() => {
    for (const [key, value] of [['CLAUDE_CONFIG_DIR', saved.config], ['FAKE_CLAUDE_HOME', saved.home], ['FAKE_LOGIN_AS', saved.as]] as const) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
    fs.rmSync(home, { recursive: true, force: true })
  })

  /** What the person does in the terminal: `claude auth login` in that drawer. */
  const signIn = async (id: string, as?: string): Promise<void> => {
    if (as) process.env.FAKE_LOGIN_AS = as
    await runCli(fakeClaude(), ['auth', 'login'], home, '', 10_000, accounts.variables(id))
  }

  it('proves the machine keeps sign-ins apart', async () => {
    expect(await accounts.capability()).toBe('supported')
    expect(accounts.capabilityIfKnown()).toBe('supported')
  })

  it('asks the credential who it is, not the shared file', async () => {
    expect(await accounts.identityOf('')).toEqual({ email: 'someone@example.com', orgUuid: 'org-1', orgName: 'org-1' })
  })

  it('adds an account: a draft first, then the account once its sign-in landed - the first one becomes current', async () => {
    const pending = accounts.beginSignIn()!
    expect(fs.existsSync(pending.storeDir)).toBe(true)
    expect(accounts.registry.read().accounts).toEqual([pending])
    expect(await accounts.completeSignIn(pending)).toEqual({ landed: 'no' })

    await signIn(pending.id)
    const landing = await accounts.completeSignIn(pending)
    expect(landing).toMatchObject({ landed: 'yes', account: { email: 'second@example.com', orgUuid: 'org-2', plan: 'max', storeDir: pending.storeDir } })
    const id = landing.landed === 'yes' ? landing.account.id : ''
    expect(accounts.current()).toBe(id)
    expect(await accounts.health(id)).toBe('present')
    expect(accounts.variables(id)).toMatchObject({ CLAUDE_SECURESTORAGE_CONFIG_DIR: pending.storeDir, ANTHROPIC_API_KEY: '' })
  })

  it('turns away the CLI’s own account signed in a second way', async () => {
    const pending = accounts.beginSignIn()!
    await signIn(pending.id, 'someone@example.com|org-1|pro')
    expect(await accounts.completeSignIn(pending)).toEqual({ landed: 'twin' })
    expect(accounts.registry.read().accounts).toEqual([])
    expect(fs.existsSync(pending.storeDir)).toBe(false)
  })

  it('gives an account signed in again its new drawer, and drops the old one', async () => {
    const first = accounts.beginSignIn()!
    await signIn(first.id)
    const added = await accounts.completeSignIn(first)
    const second = accounts.beginSignIn()!
    await signIn(second.id)
    const again = await accounts.completeSignIn(second)
    expect(again.landed === 'yes' && added.landed === 'yes' && again.account.id === added.account.id).toBe(true)
    expect(accounts.registry.read().accounts.map((a) => a.storeDir)).toEqual([second.storeDir])
    expect(fs.existsSync(first.storeDir)).toBe(false)
  })

  it('refuses a launch on an account whose drawer is gone, never falling back', async () => {
    const pending = accounts.beginSignIn()!
    await signIn(pending.id)
    const landing = await accounts.completeSignIn(pending)
    const id = landing.landed === 'yes' ? landing.account.id : ''
    fs.rmSync(pending.storeDir, { recursive: true })
    expect(accounts.environment(id)).toEqual({ ready: false, reason: 'the store folder is gone' })
    expect(accounts.environment('nobody')).toEqual({ ready: false, reason: 'no such account' })
  })

  it('forgets an account: record and drawer go, and the CLI’s own sign-in is in use again', async () => {
    const pending = accounts.beginSignIn()!
    await signIn(pending.id)
    const landing = await accounts.completeSignIn(pending)
    const id = landing.landed === 'yes' ? landing.account.id : ''
    accounts.rename(id, '  Work  ')
    expect(accounts.registry.account(id)?.alias).toBe('Work')
    accounts.forget(id)
    expect(accounts.registry.read()).toMatchObject({ current: '', accounts: [] })
    expect(fs.existsSync(pending.storeDir)).toBe(false)
  })

  it('takes off drafts nobody finished', () => {
    const pending = accounts.beginSignIn()!
    accounts.dropStaleDrafts(60_000, Date.now() + 120_000)
    expect(accounts.registry.read().accounts).toEqual([])
    expect(fs.existsSync(pending.storeDir)).toBe(false)
  })

  it('sets an unreadable registry aside rather than overwriting it', () => {
    fs.mkdirSync(path.join(home, 'codeside'), { recursive: true })
    fs.writeFileSync(path.join(home, 'codeside', 'accounts.json'), '{broken')
    expect(accounts.registry.read().accounts).toEqual([])
    expect(fs.readdirSync(path.join(home, 'codeside')).some((name) => name.startsWith('accounts.json.unreadable-'))).toBe(true)
  })
})
