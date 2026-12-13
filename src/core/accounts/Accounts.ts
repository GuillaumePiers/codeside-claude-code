import { execFile } from 'node:child_process'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { ClaudeProcess } from '../ClaudeProcess'
import { cliLaunch } from '../CliLaunch'
import { type Account, AccountRegistry, PENDING_PREFIX, isPending } from './AccountRegistry'
import { type Environment, environmentFor, keychainServiceFor, keyOf, newAccountId, newStoreDirName, probeEnvironmentFor } from './AccountEnv'

/** What `claude auth status --json` says, under a given environment. */
export interface AuthStatus {
  installed: boolean
  loggedIn: boolean
  /** `claude.ai` for a subscription - the only kind a drawer can hold. */
  method: string
  email: string
  plan: string
  /** Present from CLI 2.1.247: what proves a drawer moved the credential and nothing else. */
  projectsDirectory: string
}

export type Capability = 'supported' | 'ignored' | 'not_signed_in' | 'api_key'

export type Health = 'present' | 'absent' | 'unknown'

export interface Who {
  email: string
  orgUuid: string
  orgName: string
}

const SUBSCRIPTION_METHOD = 'claude.ai'
const STATUS_TIMEOUT_MS = 20_000
const IDENTITY_TIMEOUT_MS = 30_000
/** A negative answer is asked again after this: the machine may have been signed in meanwhile. */
const RETRY_MS = 60_000
const IDENTITY_TTL_MS = 60_000

const str = (value: unknown): string => (typeof value === 'string' ? value : '')

export const authStatus = (executable: string, cwd: string, variables: Record<string, string> = {}): Promise<AuthStatus> =>
  new Promise((resolve) => {
    const launch = cliLaunch(executable, ['auth', 'status', '--json'])
    execFile(
      launch.file,
      launch.args,
      { timeout: STATUS_TIMEOUT_MS, cwd, env: { ...process.env, ...variables } },
      (error, stdout) => {
        const none = { installed: true, loggedIn: false, method: '', email: '', plan: '', projectsDirectory: '' }
        if (error && (error as NodeJS.ErrnoException).code === 'ENOENT') return resolve({ ...none, installed: false })
        try {
          const status = JSON.parse(String(stdout)) as Record<string, unknown>
          resolve({
            installed: true,
            loggedIn: status.loggedIn === true,
            method: str(status.authMethod),
            email: str(status.email),
            plan: str(status.subscriptionType),
            projectsDirectory: str(status.projectsDirectory),
          })
        } catch {
          resolve(none)
        }
      },
    )
  })

/**
 * What the probe's answers prove (see IsolationProof.kt). [plain] is the CLI with no drawer, [reference]
 * a sign-in known to be live, [isolated] a drawer known to be empty. Supported only when the credential
 * moved AND the folder stayed - both answers naming the projects folder the plain CLI names.
 */
export const verdict = async (plain: AuthStatus, reference: AuthStatus | undefined, isolated: () => Promise<AuthStatus | undefined>): Promise<Capability> => {
  if (!reference?.loggedIn) return 'not_signed_in'
  if (reference.method && reference.method !== SUBSCRIPTION_METHOD) return 'api_key'
  const empty = await isolated()
  if (!empty) return 'ignored'
  const folderStayed = plain.projectsDirectory !== '' && [reference, empty].every((s) => s.projectsDirectory === plain.projectsDirectory)
  return !empty.loggedIn && folderStayed ? 'supported' : 'ignored'
}

export interface AccountsOptions {
  /** Where the registry and the drawers live: `~/.codeside`. */
  directory: string
  executable: () => string
  cwd: string
  home?: string
  log?: (line: string) => void
}

/**
 * The machine's Claude accounts. Ported from ClaudeAccounts.kt.
 *
 * Nothing secret is kept here: each account is an ordinary `claude auth login` in a drawer of its own,
 * which the CLI fills, refreshes and reads. The registry holds a label and a folder name.
 */
export class Accounts {
  readonly registry: AccountRegistry
  private probed?: { key: string; answer: Capability; at: number }
  private defaultWho?: { who: Who; at: number }

  constructor(private readonly options: AccountsOptions) {
    this.registry = new AccountRegistry(options.directory)
  }

  private get home(): string {
    return this.options.home ?? os.homedir()
  }

  private log(line: string): void {
    this.options.log?.(`accounts: ${line}`)
  }

  /** Which account new conversations start on; '' is the CLI's own sign-in. */
  current(): string {
    return this.registry.read().current
  }

  setCurrent(id: string): boolean {
    if (id !== '' && !this.usable(id)) return false
    return this.registry.update((data) => {
      data.current = id
    })
  }

  usable(id: string): boolean {
    const account = this.registry.account(id)
    return account !== undefined && !isPending(account)
  }

  /**
   * The environment of a process of [id]. Refused - never the default sign-in instead - when the account
   * is unknown or its drawer is gone: running a turn as somebody else is the one failure this cannot have.
   */
  environment(id: string): Environment {
    if (id === '') return environmentFor(undefined)
    const account = this.registry.account(id)
    if (!account) return { ready: false, reason: 'no such account' }
    if (!fs.existsSync(account.storeDir)) return { ready: false, reason: 'the store folder is gone' }
    return environmentFor(account.storeDir)
  }

  variables(id: string): Record<string, string> | undefined {
    const environment = this.environment(id)
    if (!environment.ready) this.log(`an account would not resolve: ${environment.reason}`)
    return environment.ready ? environment.variables : undefined
  }

  status(id: string): Promise<AuthStatus | undefined> {
    const variables = this.variables(id)
    return variables ? authStatus(this.options.executable(), this.options.cwd, variables) : Promise.resolve(undefined)
  }

  async health(id: string): Promise<Health> {
    const status = await this.status(id)
    return status ? (status.loggedIn ? 'present' : 'absent') : 'unknown'
  }

  // --- Whether this machine can keep two sign-ins apart --------------------------------

  private executableKey(): string {
    const executable = this.options.executable()
    try {
      return `${executable}|${fs.statSync(executable).mtimeMs}`
    } catch {
      return executable
    }
  }

  /** Only when already known: proving it starts processes. */
  capabilityIfKnown(): Capability | undefined {
    const held = this.probed
    if (!held || held.key !== this.executableKey()) return undefined
    if (held.answer !== 'supported' && Date.now() - held.at > RETRY_MS) return undefined
    return held.answer
  }

  async capability(): Promise<Capability> {
    const known = this.capabilityIfKnown()
    if (known) return known
    const plain = await authStatus(this.options.executable(), this.options.cwd, this.variables('') ?? {})
    const reference = plain.loggedIn ? plain : await this.liveDrawer()
    const answer = await verdict(plain, reference, async () => {
      const scratch = path.join(this.options.directory, 'probe', newStoreDirName())
      try {
        const environment = environmentFor(scratch)
        return environment.ready ? await authStatus(this.options.executable(), this.options.cwd, environment.variables) : undefined
      } finally {
        fs.rmSync(scratch, { recursive: true, force: true })
      }
    })
    this.probed = { key: this.executableKey(), answer, at: Date.now() }
    this.log(`the isolation probe answered ${answer}`)
    return answer
  }

  /** An added drawer that answers signed in, the one in use first - for a machine whose CLI's own is empty. */
  private async liveDrawer(): Promise<AuthStatus | undefined> {
    const data = this.registry.read()
    const accounts = data.accounts.filter((a) => !isPending(a)).sort((a, b) => Number(b.id === data.current) - Number(a.id === data.current))
    for (const account of accounts) {
      const status = await this.status(account.id)
      if (status?.loggedIn) return status
    }
    return undefined
  }

  // --- Who is in a drawer --------------------------------------------------------------

  /**
   * Who the credential in [id]'s drawer belongs to, asked of the credential itself: a process with a config
   * directory that lives for this one question fetches the profile and writes it there. `auth status`
   * cannot say: its address comes from `~/.claude.json`, which every drawer's processes keep rewriting.
   */
  async identityOf(id: string): Promise<Who | undefined> {
    if (id === '' && this.defaultWho && Date.now() - this.defaultWho.at < IDENTITY_TTL_MS) return this.defaultWho.who
    const storeDir = id === '' ? undefined : this.registry.account(id)?.storeDir
    if (id !== '' && !storeDir) return undefined
    const scratch = path.join(this.options.directory, 'identity', newStoreDirName())
    try {
      fs.mkdirSync(scratch, { recursive: true, mode: 0o700 })
      const environment = probeEnvironmentFor(storeDir, scratch, this.home)
      if (!environment.ready) return undefined
      await ask(this.options.executable(), this.options.cwd, environment.variables)
      const who = whoIn(path.join(scratch, '.claude.json'))
      if (who && id === '') this.defaultWho = { who, at: Date.now() }
      return who
    } catch (error) {
      this.log(`could not ask who is in a drawer: ${String(error)}`)
      return undefined
    } finally {
      fs.rmSync(scratch, { recursive: true, force: true })
    }
  }

  // --- Adding, renaming and forgetting -------------------------------------------------

  /**
   * A drawer for an account about to be signed in, and the record that owns it - written BEFORE the sign-in:
   * on macOS the credential goes to the keychain, and a sign-in abandoned halfway must leave something that
   * can still clean it up.
   */
  beginSignIn(): Account | undefined {
    const storeDir = path.join(this.options.directory, 'accounts', newStoreDirName())
    try {
      fs.mkdirSync(storeDir, { recursive: true, mode: 0o700 })
    } catch {
      this.log('the store folder could not be created')
      return undefined
    }
    const pending: Account = { id: PENDING_PREFIX + newStoreDirName(), storeDir, email: '', orgUuid: '', plan: '', alias: '', addedAt: Date.now() }
    const written = this.registry.update((data) => {
      data.accounts.push(pending)
    })
    if (!written) {
      fs.rmSync(storeDir, { recursive: true, force: true })
      this.log('the registry would not take a new account')
      return undefined
    }
    return pending
  }

  /**
   * Whether the sign-in into [pending]'s drawer has landed, and as whom. The CLI's own account signed in a
   * second way is refused (`twin`); an account already on the list gets the new drawer and loses its old one.
   */
  async completeSignIn(pending: Account): Promise<{ landed: 'no' } | { landed: 'twin' } | { landed: 'yes'; account: Account; renewed: boolean }> {
    const status = await this.status(pending.id)
    if (!status?.loggedIn) return { landed: 'no' }
    const who = await this.identityOf(pending.id)
    if (!who?.email) return { landed: 'no' }
    const key = keyOf(who.email, who.orgUuid)

    const theDefault = await this.identityOf('')
    if (theDefault?.email && keyOf(theDefault.email, theDefault.orgUuid) === key) {
      this.abandonSignIn(pending)
      return { landed: 'twin' }
    }

    const held = this.registry
      .read()
      .accounts.find((a) => !isPending(a) && a.email && keyOf(a.email, a.orgUuid) === key && a.storeDir !== pending.storeDir)
    let account: Account
    if (held) {
      account = { ...held, storeDir: pending.storeDir, plan: status.plan || held.plan }
      this.registry.update((data) => {
        data.accounts = data.accounts.filter((a) => a.id !== pending.id).map((a) => (a.id === held.id ? account : a))
      })
      this.discard(held.storeDir)
    } else {
      account = { ...pending, id: newAccountId(), email: who.email, orgUuid: who.orgUuid, plan: status.plan }
      this.registry.update((data) => {
        data.accounts = data.accounts.map((a) => (a.id === pending.id ? account : a))
        // The first account added becomes the one new conversations start on; a later one does not.
        if (data.current === '' && !data.accounts.some((a) => a.id !== account.id && !isPending(a))) data.current = account.id
      })
    }
    return { landed: 'yes', account: this.registry.account(account.id) ?? account, renewed: held !== undefined }
  }

  abandonSignIn(pending: Account): void {
    this.discard(pending.storeDir)
    this.registry.update((data) => {
      data.accounts = data.accounts.filter((a) => a.id !== pending.id)
    })
  }

  /** Drafts older than this are taken off: another window may have opened them and gone away. */
  dropStaleDrafts(maxAgeMs: number, now = Date.now()): void {
    const stale = this.registry.read().accounts.filter((a) => isPending(a) && now - a.addedAt > maxAgeMs)
    for (const draft of stale) this.abandonSignIn(draft)
  }

  rename(id: string, alias: string): void {
    const trimmed = alias.trim().slice(0, 40)
    this.registry.update((data) => {
      if (id === '') data.defaultAlias = trimmed
      else data.accounts = data.accounts.map((a) => (a.id === id ? { ...a, alias: trimmed } : a))
    })
  }

  /** Remember what the CLI's own sign-in said about itself, for the row shown before it is asked again. */
  noteDefault(email: string, plan: string): void {
    const data = this.registry.read()
    if (data.defaultEmail === email && (data.defaultPlan === plan || !plan)) return
    this.registry.update((d) => {
      d.defaultEmail = email
      if (plan) d.defaultPlan = plan
    })
  }

  /**
   * Forget an added account: its record and its drawer go. Never `claude auth logout`, which would revoke
   * the token on Anthropic's side and sign that account out of every machine the person owns.
   */
  forget(id: string): void {
    if (id === '') return
    const account = this.registry.account(id)
    if (!account) return
    this.registry.update((data) => {
      data.accounts = data.accounts.filter((a) => a.id !== id)
      if (data.current === id) data.current = ''
    })
    this.discard(account.storeDir)
  }

  /** The drawer goes, and on macOS - best-effort - the keychain item the CLI filed for it. */
  private discard(storeDir: string): void {
    if (!storeDir.startsWith(path.join(this.options.directory, 'accounts') + path.sep)) return
    fs.rmSync(storeDir, { recursive: true, force: true })
    const service = process.platform === 'darwin' ? keychainServiceFor(storeDir) : undefined
    if (service) execFile('security', ['delete-generic-password', '-s', service], () => {})
  }
}

/** The profile a process wrote into its config file, or undefined when it wrote none. */
const whoIn = (file: string): Who | undefined => {
  try {
    const root = JSON.parse(fs.readFileSync(file, 'utf8')) as { oauthAccount?: Record<string, unknown> }
    const account = root.oauthAccount
    if (!account) return undefined
    const who = { email: str(account.emailAddress), orgUuid: str(account.organizationUuid), orgName: str(account.organizationName) }
    return who.email ? who : undefined
  } catch {
    return undefined
  }
}

/** A one-off process that starts, fetches the profile and is asked the handshake every client starts with. */
const ask = (executable: string, cwd: string, variables: Record<string, string>): Promise<void> =>
  new Promise((resolve) => {
    let settled = false
    const done = (): void => {
      if (settled) return
      settled = true
      resolve()
    }
    const ping: ClaudeProcess = new ClaudeProcess({
      executable,
      cwd,
      ping: true,
      env: variables,
      onEvent: (event) => {
        if (event.type === 'control_response') ping.handleControlResponse(event)
      },
      onStderr: () => {},
      // The answer is handed over once the process is gone: one on its way out still writes its config file.
      onExit: done,
    })
    void ping.control('initialize', {}, IDENTITY_TIMEOUT_MS).finally(() => {
      ping.kill()
      setTimeout(done, 2_000)
    })
  })
