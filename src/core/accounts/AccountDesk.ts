import { runCli } from '../CliHelp'
import { type Account, isPending } from './AccountRegistry'
import { type Accounts, type Health } from './Accounts'
import type { AccountUsage } from './AccountUsage'

type Message = Record<string, unknown>

/** How often a drawer is asked whether its sign-in landed, and for how long. */
const POLL_MS = 3_000
const WAIT_MS = 10 * 60_000
/** A draft another window started and never finished is taken off after this. */
const STALE_DRAFT_MS = 15 * 60_000
/** Health changes slowly and costs a process per account: asked again after this. */
const HEALTH_FRESH_MS = 60_000
/** The screen asks every twenty seconds; figures younger than this are not asked for again. */
const FIGURES_FRESH_MS = 60_000

export interface AccountDeskOptions {
  accounts: Accounts
  executable: () => string
  cwd: string
  post: (message: unknown) => void
  /** A terminal the person can see, with these variables added; absent when there is no editor. */
  terminal?: (name: string, command: string, args: string[], env: Record<string, string>) => Promise<void>
  /** The account new conversations start on has changed, or its sign-in has: the open tabs follow it. */
  onCurrentChanged: () => void
  /** An account got a new drawer: the processes still reading the old one are raised again. */
  onRenewed?: (id: string) => void
  /** Each account's subscription windows, asked in its own config directory (see AccountUsage). */
  usage?: AccountUsage
  log: (line: string) => void
  pollMs?: number
  waitMs?: number
}

/**
 * The accounts screen: the page's `account*` messages, the list it draws, and the sign-ins under way.
 * Ported (simplified) from AccountDesk.kt.
 *
 * The list goes out in two waves: at once with what is known, then with what had to be asked of the CLI
 * (whether the machine can keep sign-ins apart at all, and each drawer's health), which takes processes.
 */
export class AccountDesk {
  private adding?: { pending: Account; timer?: NodeJS.Timeout; startedAt: number }
  private readonly signingIn = new Map<string, { timer?: NodeJS.Timeout; startedAt: number }>()
  private readonly health = new Map<string, Health>()
  private round?: Promise<void>
  private healthAt = 0
  private disposed = false

  constructor(private readonly options: AccountDeskOptions) {}

  private get accounts(): Accounts {
    return this.options.accounts
  }

  /** True when the message was the screen's. */
  handle(message: Message): boolean {
    const id = typeof message.id === 'string' ? message.id : ''
    switch (message.type) {
      case 'accountList':
        this.sendList(true)
        return true
      case 'accountUse':
        this.use(id)
        return true
      case 'accountAdd':
        void this.add()
        return true
      case 'accountCancel':
        this.cancelAdd()
        return true
      case 'accountSignIn':
        this.signInAgain(id)
        return true
      case 'accountSignInStop':
        this.stopSignIn(id)
        this.sendList(false)
        return true
      case 'accountForget':
        this.forget(id)
        return true
      case 'accountLogout':
        void this.logout(id)
        return true
      case 'accountRename':
        this.accounts.rename(id, typeof message.alias === 'string' ? message.alias : '')
        this.sendList(false)
        return true
      case 'designLogin':
        this.designLogin()
        return true
      default:
        return false
    }
  }

  dispose(): void {
    this.disposed = true
    if (this.adding?.timer) clearTimeout(this.adding.timer)
    for (const wait of this.signingIn.values()) if (wait.timer) clearTimeout(wait.timer)
    this.signingIn.clear()
  }

  /** The list as known now and, with [withHealth], again once the CLI has been asked. */
  sendList(withHealth: boolean): void {
    if (this.disposed) return
    this.accounts.dropStaleDrafts(STALE_DRAFT_MS)
    this.options.post(this.listMessage())
    if (withHealth && !this.round) {
      this.round = this.ask()
        .catch((error: unknown) => this.options.log(`accounts: the round failed: ${String(error)}`))
        .finally(() => {
          this.round = undefined
          if (!this.disposed) this.options.post(this.listMessage())
        })
    }
  }

  private async ask(): Promise<void> {
    await this.accounts.capability()
    if (Date.now() - this.healthAt >= HEALTH_FRESH_MS) {
      this.healthAt = Date.now()
      await this.askHealth()
    }
    const usage = this.options.usage
    if (!usage) return
    for (const id of ['', ...this.accounts.registry.read().accounts.filter((a) => !isPending(a)).map((a) => a.id)]) {
      if (this.health.get(id) === 'present' && !usage.fresh(id, FIGURES_FRESH_MS)) usage.request(id)
    }
  }

  private async askHealth(): Promise<void> {
    const plain = await this.accounts.status('')
    this.health.set('', plain ? (plain.loggedIn ? 'present' : 'absent') : 'unknown')
    if (plain?.loggedIn) {
      const who = await this.accounts.identityOf('')
      this.accounts.noteDefault(who?.email ?? plain.email, plain.plan)
    }
    for (const account of this.accounts.registry.read().accounts) {
      if (!isPending(account)) this.health.set(account.id, await this.accounts.health(account.id))
    }
  }

  private listMessage(): Message {
    const data = this.accounts.registry.read()
    const capability = this.accounts.capabilityIfKnown()
    return {
      type: 'accounts',
      accounts: [
        {
          id: '',
          alias: data.defaultAlias,
          email: data.defaultEmail,
          plan: data.defaultPlan,
          isDefault: true,
          ...(this.health.has('') ? { health: this.health.get('') } : {}),
          ...(this.signingIn.has('') ? { signingIn: true } : {}),
        },
        ...data.accounts.map((account) => ({
          id: account.id,
          alias: account.alias,
          email: account.email,
          plan: account.plan,
          ...(isPending(account) ? { pending: true } : {}),
          ...(this.health.has(account.id) ? { health: this.health.get(account.id) } : {}),
          ...(this.signingIn.has(account.id) ? { signingIn: true } : {}),
        })),
      ],
      ...(capability ? { capability } : {}),
      current: data.current,
      ...(this.adding ? { pending: true } : {}),
    }
  }

  private outcome(code: string): void {
    this.options.post({ type: 'accountOutcome', code })
  }

  private use(id: string): void {
    if (!this.accounts.setCurrent(id)) {
      this.outcome('unknown')
      return
    }
    this.options.onCurrentChanged()
    this.sendList(false)
  }

  private async add(): Promise<void> {
    if (this.adding) return this.outcome('already-running')
    const terminal = this.options.terminal
    if (!terminal) return this.outcome('no-terminal')
    // A button that could overwrite the sign-in in use must not work on a machine that has not proven it cannot.
    if ((await this.accounts.capability()) !== 'supported') return this.outcome('not-supported')
    const pending = this.accounts.beginSignIn()
    if (!pending) return this.outcome('no-store')
    const variables = this.accounts.variables(pending.id)
    if (!variables) {
      this.accounts.abandonSignIn(pending)
      return this.outcome('no-drawer')
    }
    this.adding = { pending, startedAt: Date.now() }
    this.sendList(false)
    terminal('Claude sign-in (new account)', this.options.executable(), ['auth', 'login'], variables).catch(() => {})
    this.waitForAdd()
  }

  private waitForAdd(): void {
    const adding = this.adding
    if (!adding || this.disposed) return
    adding.timer = setTimeout(() => {
      void (async () => {
        if (this.adding !== adding) return
        const landing = await this.accounts.completeSignIn(adding.pending)
        if (this.adding !== adding) return
        if (landing.landed === 'no') {
          if (Date.now() - adding.startedAt < (this.options.waitMs ?? WAIT_MS)) return this.waitForAdd()
          this.adding = undefined
          this.accounts.abandonSignIn(adding.pending)
          this.outcome('did-not-land')
          return this.sendList(false)
        }
        this.adding = undefined
        if (landing.landed === 'twin') this.outcome('already-here')
        else {
          if (landing.renewed) {
            this.options.onRenewed?.(landing.account.id)
            this.options.usage?.forget(landing.account.id)
          }
          this.healthAt = 0
          this.options.onCurrentChanged()
        }
        this.sendList(true)
      })()
    }, this.options.pollMs ?? POLL_MS)
  }

  private cancelAdd(): void {
    const adding = this.adding
    if (!adding) return
    this.adding = undefined
    if (adding.timer) clearTimeout(adding.timer)
    this.accounts.abandonSignIn(adding.pending)
    this.sendList(false)
  }

  /** A row whose credential is gone, signed in again in its own drawer. */
  private signInAgain(id: string): void {
    const terminal = this.options.terminal
    if (!terminal) return this.outcome('no-terminal')
    if (this.signingIn.has(id)) return this.outcome('already-running')
    const variables = this.accounts.variables(id)
    if (!variables) return this.outcome('no-drawer')
    this.signingIn.set(id, { startedAt: Date.now() })
    this.sendList(false)
    terminal('Claude sign-in', this.options.executable(), ['auth', 'login'], variables).catch(() => {})
    this.waitForSignIn(id)
  }

  private waitForSignIn(id: string): void {
    const wait = this.signingIn.get(id)
    if (!wait || this.disposed) return
    wait.timer = setTimeout(() => {
      void (async () => {
        if (this.signingIn.get(id) !== wait) return
        const status = await this.accounts.status(id)
        if (this.signingIn.get(id) !== wait) return
        if (!status?.loggedIn) {
          if (Date.now() - wait.startedAt < (this.options.waitMs ?? WAIT_MS)) return this.waitForSignIn(id)
          this.signingIn.delete(id)
          this.outcome('did-not-land')
          return this.sendList(false)
        }
        this.signingIn.delete(id)
        this.health.set(id, 'present')
        this.healthAt = 0
        if (id === this.accounts.current()) this.options.onCurrentChanged()
        this.sendList(true)
      })()
    }, this.options.pollMs ?? POLL_MS)
  }

  private stopSignIn(id: string): void {
    const wait = this.signingIn.get(id)
    if (wait?.timer) clearTimeout(wait.timer)
    this.signingIn.delete(id)
  }

  private forget(id: string): void {
    if (id === '') return this.sendList(false)
    this.stopSignIn(id)
    this.accounts.forget(id)
    this.options.usage?.forget(id)
    this.health.delete(id)
    // Tabs still running on it move to the account in use, whether or not it was that one.
    this.options.onCurrentChanged()
    this.sendList(false)
  }

  /** Sign out of the CLI's own sign-in - which revokes it - and move to another signed-in account if there is one. */
  private async logout(id: string): Promise<void> {
    if (id !== '') return this.outcome('unknown')
    const run = await runCli(this.options.executable(), ['auth', 'logout'], this.options.cwd, '', 30_000, this.accounts.variables('') ?? {})
    if (!run.ok) {
      this.outcome('logout-failed')
      return this.sendList(true)
    }
    this.health.set('', 'absent')
    if (this.accounts.current() === '') {
      for (const account of this.accounts.registry.read().accounts) {
        if (isPending(account)) continue
        if ((await this.accounts.status(account.id))?.loggedIn) {
          this.accounts.setCurrent(account.id)
          break
        }
      }
    }
    this.options.onCurrentChanged()
    this.sendList(true)
  }

  /** Claude Design signs in per account, and only an interactive CLI can do it. */
  private designLogin(): void {
    const terminal = this.options.terminal
    if (!terminal) return this.outcome('no-terminal')
    const variables = this.accounts.variables(this.accounts.current())
    if (!variables) return this.outcome('design-no-account')
    terminal('Claude Design sign-in', this.options.executable(), ['/design-login'], variables).catch(() => {})
  }
}
