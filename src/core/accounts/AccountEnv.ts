import { createHash, randomBytes } from 'node:crypto'
import * as path from 'node:path'

/**
 * The environment a Claude account travels in. Ported from AccountStore.kt.
 *
 * One variable moves the credential and nothing else: `CLAUDE_SECURESTORAGE_CONFIG_DIR` names a drawer the
 * CLI files that account's sign-in in (the keychain on macOS, a file inside the drawer elsewhere), while
 * `~/.claude` - transcripts, settings, skills, hooks, MCP servers - stays shared. The variable is
 * undocumented, so the feature is only offered once a probe has shown it does exactly that (see
 * Accounts.capability). `CLAUDE_CONFIG_DIR` would move everything and is never used for a conversation.
 */
export const STORE_VARIABLE = 'CLAUDE_SECURESTORAGE_CONFIG_DIR'
export const CONFIG_VARIABLE = 'CLAUDE_CONFIG_DIR'
export const PLUGIN_SEED_VARIABLE = 'CLAUDE_CODE_PLUGIN_SEED_DIR'
/** Each outranks the drawer in the CLI's order: any one left standing means the chosen account is ignored. */
export const OUTRANKING_VARIABLES = ['ANTHROPIC_API_KEY', 'ANTHROPIC_AUTH_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN']

export type Environment = { ready: true; variables: Record<string, string> } | { ready: false; reason: string }

/**
 * Why this drawer may not be used. Blank is the dangerous one: the CLI reads an empty value as its own
 * default drawer, and a turn started that way runs - and is billed - on another subscription. A relative
 * path would put the credential inside whatever repository the conversation is about.
 */
export const refusalFor = (storeDir: string): string | undefined => {
  if (!storeDir.trim()) return 'blank store directory'
  if (storeDir.includes('\u0000')) return 'store directory contains a null character'
  if (!path.isAbsolute(storeDir)) return 'relative store directory'
  return undefined
}

/**
 * The login name on macOS, where the CLI passes `USER` to the keychain: without it `auth status` answers
 * signed out on a signed-in machine. Never overridden when present.
 */
const withUserName = (base: Record<string, string | undefined>, platform: string): Record<string, string> => {
  const variables: Record<string, string> = {}
  if (platform === 'darwin' && !base.USER?.trim()) variables.USER = base.LOGNAME?.trim() || 'claude-code-user'
  return variables
}

/** Case-insensitive on Windows, where `Anthropic_Api_Key` and `ANTHROPIC_API_KEY` are one variable. */
const sameName = (a: string, b: string, platform: string): boolean => (platform === 'win32' ? a.toUpperCase() === b.toUpperCase() : a === b)

/**
 * The variables added to a process of the account filed in [storeDir], over the environment it inherits.
 * Undefined [storeDir] is the CLI's own sign-in, and then nothing changes at all. The outranking keys are
 * set empty rather than left out: the child's environment is the parent's with these on top.
 */
export const environmentFor = (
  storeDir: string | undefined,
  base: Record<string, string | undefined> = process.env,
  platform: string = process.platform,
): Environment => {
  const variables = withUserName(base, platform)
  if (storeDir === undefined) return { ready: true, variables }
  const refusal = refusalFor(storeDir)
  if (refusal) return { ready: false, reason: refusal }
  for (const name of OUTRANKING_VARIABLES) {
    variables[name] = ''
    if (platform === 'win32') for (const key of Object.keys(base)) if (sameName(key, name, platform)) variables[key] = ''
  }
  variables[STORE_VARIABLE] = storeDir
  return { ready: true, variables }
}

/**
 * The plugins already on the person's disk, for a process with a config directory of its own: without them
 * a non-interactive CLI clones every declared marketplace again on each start (measured by the original
 * author at 321 GB of abandoned clones).
 */
export const pluginSeed = (base: Record<string, string | undefined>, home: string, separator = path.delimiter): string | undefined => {
  const config = base[CONFIG_VARIABLE]?.trim() || path.join(home, '.claude')
  const own = path.isAbsolute(config) ? path.join(config, 'plugins') : undefined
  const theirs = (base[PLUGIN_SEED_VARIABLE] ?? '').split(separator).filter((seed) => seed.trim())
  const seeds = [...new Set([...theirs, ...(own ? [own] : [])])]
  return seeds.length > 0 ? seeds.join(separator) : undefined
}

/**
 * The environment for a one-off question about an account (who it is): the same drawer, and a config
 * directory that lives for that one question, so the profile the CLI writes there is nobody else's. Only
 * for asking: a conversation run this way would be on another machine's history.
 */
export const probeEnvironmentFor = (
  storeDir: string | undefined,
  configDir: string,
  home: string,
  base: Record<string, string | undefined> = process.env,
  platform: string = process.platform,
): Environment => {
  const refusal = refusalFor(configDir)
  if (refusal) return { ready: false, reason: `probe config directory: ${refusal}` }
  const resolved = environmentFor(storeDir, base, platform)
  if (!resolved.ready) return resolved
  const variables: Record<string, string> = { ...resolved.variables, [CONFIG_VARIABLE]: configDir }
  // With a config directory of our own, "not set" would look for the credential there: empty is the default drawer.
  if (storeDir === undefined) variables[STORE_VARIABLE] = ''
  const seed = pluginSeed(base, home)
  if (seed) variables[PLUGIN_SEED_VARIABLE] = seed
  return { ready: true, variables }
}

/** A drawer's name: opaque and random, never derived from who the account is, and never renamed once made. */
export const newStoreDirName = (): string => `s-${randomBytes(8).toString('hex')}`

/** A record's id: opaque and random, so a label found to be wrong can be corrected without moving anything. */
export const newAccountId = (): string => randomBytes(8).toString('hex')

/** Which account an identity names: an address can hold a personal plan and a team seat at once. */
export const keyOf = (email: string, orgUuid: string): string =>
  createHash('sha256').update(`${email}|${orgUuid}`).digest('hex').slice(0, 16)

/**
 * The keychain service the CLI uses for a drawer on macOS - reconstructed, so only best-effort: used to
 * delete an item we caused to exist when its account is forgotten.
 */
export const keychainServiceFor = (storeDir: string): string | undefined => {
  if (refusalFor(storeDir)) return undefined
  const suffix = createHash('sha256').update(storeDir.normalize('NFC')).digest('hex').slice(0, 8)
  return suffix ? `Claude Code-credentials-${suffix}` : undefined
}
