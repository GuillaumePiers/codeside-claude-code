import * as fs from 'node:fs'
import * as path from 'node:path'

/** One added account: a drawer and who it holds. The CLI's own sign-in has no record (its id is ''). */
export interface Account {
  /** Opaque; `pending-...` while its sign-in has not landed. */
  id: string
  /** The drawer the CLI files this account's credential in - absolute, never renamed. */
  storeDir: string
  email: string
  orgUuid: string
  plan: string
  /** The person's own name for it - "Work", "Home". */
  alias: string
  addedAt: number
}

export interface RegistryData {
  version: 1
  /** Which account new conversations start on; '' is the CLI's own sign-in. */
  current: string
  /** The CLI's own sign-in's address, last time it said - shown before it is asked again. */
  defaultEmail: string
  defaultPlan: string
  defaultAlias: string
  accounts: Account[]
}

export const PENDING_PREFIX = 'pending-'
export const isPending = (account: Account): boolean => account.id.startsWith(PENDING_PREFIX)

const empty = (): RegistryData => ({ version: 1, current: '', defaultEmail: '', defaultPlan: '', defaultAlias: '', accounts: [] })

const text = (value: unknown): string => (typeof value === 'string' ? value : '')

const decode = (raw: string): RegistryData | undefined => {
  let root: Record<string, unknown>
  try {
    root = JSON.parse(raw) as Record<string, unknown>
  } catch {
    return undefined
  }
  if (!root || typeof root !== 'object' || root.version !== 1 || !Array.isArray(root.accounts)) return undefined
  const accounts: Account[] = []
  for (const entry of root.accounts as unknown[]) {
    if (!entry || typeof entry !== 'object') continue
    const a = entry as Record<string, unknown>
    if (!text(a.id) || !text(a.storeDir)) continue
    accounts.push({
      id: text(a.id),
      storeDir: text(a.storeDir),
      email: text(a.email),
      orgUuid: text(a.orgUuid),
      plan: text(a.plan),
      alias: text(a.alias),
      addedAt: typeof a.addedAt === 'number' ? a.addedAt : 0,
    })
  }
  const current = text(root.current)
  return {
    version: 1,
    current: current === '' || accounts.some((a) => a.id === current && !isPending(a)) ? current : '',
    defaultEmail: text(root.defaultEmail),
    defaultPlan: text(root.defaultPlan),
    defaultAlias: text(root.defaultAlias),
    accounts,
  }
}

/**
 * The machine's accounts: one file shared by every VSCode window and variant (`~/.codeside/accounts.json`),
 * beside the drawers it names. Ported from AccountsState.kt.
 *
 * Read from disk on every question and changed by read-modify-write, so another window's change is never
 * overwritten by an old copy. A file that cannot be read is set aside rather than overwritten: an empty
 * list is the safe end of a bad read, a drawer nothing points at is not.
 */
export class AccountRegistry {
  readonly file: string

  constructor(readonly directory: string) {
    this.file = path.join(directory, 'accounts.json')
  }

  read(): RegistryData {
    let raw: string
    try {
      raw = fs.readFileSync(this.file, 'utf8')
    } catch {
      return empty()
    }
    const data = decode(raw)
    if (data) return data
    try {
      fs.renameSync(this.file, `${this.file}.unreadable-${Date.now()}`)
    } catch {
      // Left where it is; it reads as empty either way.
    }
    return empty()
  }

  /** Change the registry; false when it could not be written - a sign-in must then not start. */
  update(change: (data: RegistryData) => void): boolean {
    const data = this.read()
    change(data)
    try {
      fs.mkdirSync(this.directory, { recursive: true, mode: 0o700 })
      const temporary = `${this.file}.${process.pid}.tmp`
      fs.writeFileSync(temporary, JSON.stringify(data, null, 2), { mode: 0o600 })
      fs.renameSync(temporary, this.file)
      return true
    } catch {
      return false
    }
  }

  account(id: string): Account | undefined {
    return this.read().accounts.find((account) => account.id === id)
  }
}
