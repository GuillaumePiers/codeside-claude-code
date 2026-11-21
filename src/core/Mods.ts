/**
 * What the stream says on behalf of a mod (Claude Code 2.1.287 and later: a plugin whose code runs inside
 * the CLI). Ported from ModLines.kt, ModStates.kt and AddedCommands.kt.
 *
 * A host that attached no surface of its own still hears about mods: `system` lines with a `ui_` subtype,
 * a question with an id of the CLI's making, commands registered after the first catalogue. None of it
 * exists without a mod, so a conversation that has none goes through none of this.
 */

type Event = Record<string, unknown>

export type ModKind =
  /** Nothing anybody here can use - the redraw request, up to ten a second, and the rest of the surface talk. */
  | 'drop'
  /** A state the latest line replaces: kept per slot and handed to a page that reloads. */
  | 'state'
  /** True only now: sent and not kept. */
  | 'live'
  /** A line of the conversation. */
  | 'feed'

export const MOD_STATUS = 'ui_status'
export const MOD_PANES = 'ui_panes'
const MOD_TOAST = 'ui_toast'
const MOD_LOG = 'ui_log'
const STATUS_SLOT = 'status:'
const MOD_QUESTION_PREFIX = 'toolu_plugin_'
/** A subtype of this side's own making, which the CLI never sends - see feed/mods.ts. */
export const MOD_QUESTION = 'acc_mod_question'

/** Undefined for every event that is not a mod's - which is every event of a conversation without one. */
export const modKindOf = (event: Event): ModKind | undefined => {
  if (event.type !== 'system' || typeof event.subtype !== 'string' || !event.subtype.startsWith('ui_')) return undefined
  switch (event.subtype) {
    case MOD_STATUS:
    case MOD_PANES:
      return 'state'
    case MOD_TOAST:
      return 'live'
    case MOD_LOG:
      return 'feed'
    default:
      return 'drop'
  }
}

/** One status line per mod, and one list of open panes for the conversation. */
export const modSlotOf = (event: Event): string | undefined => {
  if (event.subtype === MOD_STATUS) return `${STATUS_SLOT}${typeof event.plugin === 'string' ? event.plugin : ''}`
  if (event.subtype === MOD_PANES) return MOD_PANES
  return undefined
}

/** Whether a state takes its slot back to nothing: a status cleared, or no pane left open. */
export const isNothing = (event: Event): boolean => {
  if (event.subtype === MOD_STATUS) return typeof event.text !== 'string' || event.text === ''
  if (event.subtype === MOD_PANES) return !Array.isArray(event.panes) || event.panes.length === 0
  return false
}

/** The event that takes a kept state off the screen, in the CLI's own words for "nothing". */
export const clearedState = (slot: string): Event | undefined => {
  if (slot === MOD_PANES) return { type: 'system', subtype: MOD_PANES, panes: [] }
  if (slot.startsWith(STATUS_SLOT)) return { type: 'system', subtype: MOD_STATUS, plugin: slot.slice(STATUS_SLOT.length), text: null }
  return undefined
}

/** A mod asks through the CLI, which names the question itself - never as the API names a tool call. */
export const isModQuestion = (toolUseId: string): boolean => toolUseId.startsWith(MOD_QUESTION_PREFIX)

/** The card for a mod's question, as an event: there is no call in the conversation to draw it from. */
export const modQuestionEvent = (toolUseId: string, input: Record<string, unknown>): Event => ({
  type: 'system',
  subtype: MOD_QUESTION,
  tool_use_id: toolUseId,
  input,
})

/** What a conversation's mods have standing: the latest event per slot, in the order slots were first filled. */
export class ModStates {
  private readonly bySession = new Map<string, Map<string, Event>>()

  keep(sessionId: string, slot: string, event: Event): void {
    let slots = this.bySession.get(sessionId)
    if (!slots) this.bySession.set(sessionId, (slots = new Map<string, Event>()))
    if (isNothing(event)) slots.delete(slot)
    else slots.set(slot, event)
  }

  of(sessionId: string): Event[] {
    return [...(this.bySession.get(sessionId)?.values() ?? [])]
  }

  /** Let go of everything; the slots that were filled come back. */
  clear(sessionId: string): string[] {
    const slots = this.bySession.get(sessionId)
    this.bySession.delete(sessionId)
    return slots ? [...slots.keys()] : []
  }
}

export interface CommandHint {
  description: string
  argumentHint: string
}

export interface DescribedCommand extends CommandHint {
  name: string
  builtin: boolean
  /**
   * Could be a mod's - read only together with "not in the process's first catalogue". The skills synced
   * from claude.ai carry `aliases`, an MCP server's prompts are named for show (`server:prompt (MCP)`), and
   * a mod's command name is letters, digits, `_` and `-` up to 64 characters.
   */
  fromMod: boolean
}

const MOD_COMMAND_NAME = /^[A-Za-z0-9_-]{1,64}$/

/** The catalogue out of a `system:commands_changed` event, or undefined when the event is not one. */
export const changedCommands = (event: Event): DescribedCommand[] | undefined => {
  if (event.type !== 'system' || event.subtype !== 'commands_changed' || event.task_id !== undefined) return undefined
  if (!Array.isArray(event.commands)) return undefined
  const described: DescribedCommand[] = []
  for (const entry of event.commands as unknown[]) {
    if (!entry || typeof entry !== 'object') continue
    const command = entry as Event
    const name = typeof command.name === 'string' ? command.name : ''
    if (!name) continue
    const builtin = command.builtin === true
    described.push({
      name,
      description: typeof command.description === 'string' ? command.description : '',
      argumentHint: typeof command.argumentHint === 'string' ? command.argumentHint : '',
      builtin,
      fromMod: !builtin && !('aliases' in command) && MOD_COMMAND_NAME.test(name) && !name.startsWith('mcp__'),
    })
  }
  return described
}

/**
 * The commands a conversation's CLI came to know after its first catalogue - a mod's. Per conversation,
 * because each process reports its own; one map for the project, because the hint is one.
 */
export class AddedCommands {
  private readonly firstCatalogue = new Map<string, Set<string>>()
  private readonly added = new Map<string, Map<string, CommandHint>>()

  /** The first catalogue a process reports, kept until the process is replaced. */
  noteCatalogue(sessionId: string, names: string[]): void {
    if (!this.firstCatalogue.has(sessionId)) this.firstCatalogue.set(sessionId, new Set(names))
  }

  /** A later catalogue; true when what the project's hint adds has changed. */
  noteChanged(sessionId: string, commands: DescribedCommand[]): boolean {
    const first = this.firstCatalogue.get(sessionId)
    if (!first) return false
    const now = new Map<string, CommandHint>()
    for (const command of commands) {
      if (command.fromMod && !first.has(command.name)) now.set(command.name, { description: command.description, argumentHint: command.argumentHint })
    }
    const before = JSON.stringify(this.all())
    if (now.size === 0) this.added.delete(sessionId)
    else this.added.set(sessionId, now)
    return JSON.stringify(this.all()) !== before
  }

  /** A new process or a closed conversation: what it learned goes. True when the project's map lost something. */
  forget(sessionId: string): boolean {
    this.firstCatalogue.delete(sessionId)
    return this.added.delete(sessionId)
  }

  /** Over every conversation of the project; the first to name a command wins. */
  all(): Record<string, CommandHint> {
    const merged: Record<string, CommandHint> = {}
    for (const commands of this.added.values()) {
      for (const [name, hint] of commands) if (!(name in merged)) merged[name] = hint
    }
    return merged
  }
}
