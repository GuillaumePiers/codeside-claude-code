import { randomUUID } from 'node:crypto'
import * as fs from 'node:fs'
import * as path from 'node:path'
import type {
  Scenario,
  ScenarioCard,
  ScenarioCardSlot,
  ScenarioHead,
  ScenarioInput,
  ScenarioScope,
  ScenarioStage,
} from '../../../webview/src/protocol'
// The page says what is wrong with a scenario as it is typed, the extension before it runs: one rule.
import { MAX_CARD_RETRIES, passesOf } from '../../../webview/src/scenarios/rules'

export const SCENARIO_VERSION = 1
export const ORDER_FILE = '.order.json'
const MAX_ID = 64

/** Why a drag could not land, as the page's words name it. */
export const GONE = 'scenarioGone'
export const TWIN = 'scenarioOnBothShelves'
export const NOT_MOVED = 'scenarioNotMoved'
export const NOT_ORDERED = 'orderNotWritten'

export const normalizeScope = (raw: unknown): ScenarioScope => (raw === 'user' ? 'user' : 'project')

/** A name this side can put into a path. */
export const usableId = (id: string): boolean => id.trim() !== '' && id.length <= MAX_ID && /^[\p{L}\p{N}_-]+$/u.test(id)

export const newId = (): string => randomUUID().replace(/-/g, '').slice(0, 16)

type Raw = Record<string, unknown>

const text = (value: unknown, fallback = ''): string => (typeof value === 'string' ? value : fallback)
const num = (value: unknown, fallback: number): number => (typeof value === 'number' && Number.isFinite(value) ? value : fallback)
const list = (value: unknown): Raw[] => (Array.isArray(value) ? value.filter((v): v is Raw => Boolean(v) && typeof v === 'object') : [])
const obj = (value: unknown): Raw => (value && typeof value === 'object' && !Array.isArray(value) ? (value as Raw) : {})

/**
 * A scenario read the way the original reads one: every field it does not carry takes its default, unknown
 * fields are dropped, and the order of the keys is the one the file is written in - so a file shared with
 * the JetBrains plugin through the repository does not change for nothing.
 */
const decode = (raw: Raw, scope: ScenarioScope): Scenario => {
  const head = obj(raw.head)
  return {
    version: num(raw.version, SCENARIO_VERSION),
    id: text(raw.id),
    name: text(raw.name),
    createdAt: num(raw.createdAt, 0),
    updatedAt: num(raw.updatedAt, 0),
    inputs: list(raw.inputs).map(
      (input): ScenarioInput => ({
        id: text(input.id),
        name: text(input.name),
        label: text(input.label),
        placeholder: text(input.placeholder),
        required: input.required === true,
      }),
    ),
    head: {
      briefing: text(head.briefing),
      model: text(head.model),
      effort: text(head.effort),
      permissionMode: text(head.permissionMode, 'default'),
      onQuestion: text(head.onQuestion, 'head') as ScenarioHead['onQuestion'],
      retries: num(head.retries, 2),
      onGiveUp: text(head.onGiveUp, 'stop') as NonNullable<ScenarioHead['onGiveUp']>,
    },
    stages: list(raw.stages).map((stage): ScenarioStage => {
      const each = stage.each && typeof stage.each === 'object' ? obj(stage.each) : undefined
      return {
        id: text(stage.id),
        title: text(stage.title),
        repeat: num(stage.repeat, 1),
        untilDone: stage.untilDone === true,
        each: each ? { name: text(each.name), description: text(each.description) } : null,
        cards: list(stage.cards).map(
          (card): ScenarioCard => ({
            id: text(card.id),
            title: text(card.title),
            prompt: text(card.prompt),
            slots: list(card.slots).map((slot): ScenarioCardSlot => ({ id: text(slot.id), name: text(slot.name), description: text(slot.description) })),
            dod: text(card.dod),
            after: text(card.after),
            model: text(card.model),
            effort: text(card.effort),
            permissionMode: text(card.permissionMode),
          }),
        ),
      }
    }),
    scope,
  }
}

/** What goes into the file: everything but the shelf, which is where the file lies. */
const encode = (scenario: Scenario): string => {
  const stored: Partial<Scenario> = { ...scenario }
  delete stored.scope
  delete stored.trimmed
  return JSON.stringify(stored, null, 4)
}

/** The passes and the retries kept inside what the rules allow, as the original does on read and write. */
const bounded = (scenario: Scenario): Scenario => ({
  ...scenario,
  stages: scenario.stages.map((stage) => ({ ...stage, repeat: passesOf(stage) })),
  head: { ...scenario.head, retries: Math.min(MAX_CARD_RETRIES, Math.max(0, Math.trunc(scenario.head.retries))) },
})

const writeAtomically = (file: string, content: string): void => {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  const part = `${file}.part`
  fs.writeFileSync(part, content)
  fs.renameSync(part, file)
}

/**
 * The two shelves of scenarios. Ported from ScenarioStore.kt: the project's in `.claude/scenarios/` (shared
 * through the repository), the person's in `~/.claude/scenarios/` (CLAUDE_CONFIG_DIR when set) - the same
 * folders as the JetBrains plugin, so both read the same files. One JSON file per scenario, and the order
 * of a shelf in its `.order.json`.
 */
export class ScenarioStore {
  constructor(
    private readonly workingDirectory: string | undefined,
    private readonly claudeHome: string,
    private readonly log: (line: string) => void = () => {},
  ) {}

  projectDirectory(): string | undefined {
    return this.workingDirectory ? path.join(this.workingDirectory, '.claude', 'scenarios') : undefined
  }

  userDirectory(): string {
    return path.join(this.claudeHome, 'scenarios')
  }

  private directoryOf(scope: string): string | undefined {
    return normalizeScope(scope) === 'user' ? this.userDirectory() : this.projectDirectory()
  }

  /** Whether the place a missing shelf would be made in is there: "none yet" and "no answer" are not one thing. */
  private reachable(scope: string): boolean {
    const parent = normalizeScope(scope) === 'user' ? path.dirname(this.claudeHome) : this.workingDirectory
    try {
      return parent !== undefined && fs.statSync(parent).isDirectory()
    } catch {
      return false
    }
  }

  all(): Scenario[] {
    return [...(this.shelf('project') ?? []), ...(this.shelf('user') ?? [])]
  }

  find(id: string, scope: string): Scenario | undefined {
    return (this.shelf(scope) ?? []).find((scenario) => scenario.id === id)
  }

  /** A shelf in its order, or undefined when it could not be looked at at all. */
  shelf(scope: string): Scenario[] | undefined {
    const directory = this.directoryOf(scope)
    if (!directory) return undefined
    let names: string[]
    try {
      names = fs.readdirSync(directory)
    } catch {
      return this.reachable(scope) ? [] : undefined
    }
    const rank = new Map(this.orderOf(directory).map((id, at) => [id, at]))
    return names
      .filter((name) => name.endsWith('.json') && !name.startsWith('.'))
      .map((name) => this.parse(path.join(directory, name), normalizeScope(scope)))
      .filter((scenario): scenario is Scenario => scenario !== undefined)
      .sort((a, b) => a.createdAt - b.createdAt)
      .sort((a, b) => (rank.get(a.id) ?? Number.MAX_SAFE_INTEGER) - (rank.get(b.id) ?? Number.MAX_SAFE_INTEGER))
  }

  private parse(file: string, scope: ScenarioScope): Scenario | undefined {
    let raw: Raw
    let modified: number
    try {
      if (!fs.statSync(file).isFile()) return undefined
      modified = Math.round(fs.statSync(file).mtimeMs)
      raw = obj(JSON.parse(fs.readFileSync(file, 'utf8')))
    } catch (error) {
      this.log(`scenarios: unreadable ${path.basename(file)}: ${String(error)}`)
      return undefined
    }
    const scenario = decode(raw, scope)
    return bounded({
      ...scenario,
      id: scenario.id.trim() || path.basename(file, '.json'),
      name: scenario.name.trim() || 'Untitled',
      createdAt: scenario.createdAt > 0 ? scenario.createdAt : modified,
      updatedAt: scenario.updatedAt > 0 ? scenario.updatedAt : modified,
    })
  }

  private orderOf(directory: string): string[] {
    try {
      const order = obj(JSON.parse(fs.readFileSync(path.join(directory, ORDER_FILE), 'utf8'))).order
      return Array.isArray(order) ? [...new Set(order.filter((id): id is string => typeof id === 'string'))] : []
    } catch {
      return []
    }
  }

  /** Write one down on [scope]'s shelf - and take it off the other one: two files under one id is a scenario edited on one and run off the other. */
  save(scenario: unknown, scope: string): Scenario | undefined {
    const chosen = normalizeScope(scope)
    const directory = this.directoryOf(chosen)
    if (!directory) return undefined
    const now = Date.now()
    const given = decode(obj(scenario), chosen)
    const stored = bounded({
      ...given,
      version: SCENARIO_VERSION,
      // An unusable id cannot have come from a scenario this side wrote: replaced rather than refused.
      id: usableId(given.id) ? given.id : newId(),
      name: given.name.trim() || 'Untitled',
      createdAt: given.createdAt > 0 ? given.createdAt : now,
      updatedAt: now,
    })
    try {
      writeAtomically(path.join(directory, `${stored.id}.json`), encode(stored))
      const other = this.directoryOf(chosen === 'user' ? 'project' : 'user')
      if (other) fs.rmSync(path.join(other, `${stored.id}.json`), { force: true })
      return stored
    } catch (error) {
      this.log(`scenarios: could not write a scenario: ${String(error)}`)
      return undefined
    }
  }

  delete(id: string, scope: string): boolean {
    const directory = this.directoryOf(scope)
    if (!usableId(id) || !directory) return false
    const file = path.join(directory, `${id}.json`)
    try {
      if (!fs.statSync(file).isFile()) return false
      fs.rmSync(file)
      return true
    } catch {
      return false
    }
  }

  /** A copy beside it, under fresh ids all the way down. */
  duplicate(id: string, scope: string): Scenario | undefined {
    const source = this.find(id, scope)
    if (!source) return undefined
    return this.save(
      {
        ...source,
        id: newId(),
        name: `${source.name} copy`,
        createdAt: 0,
        updatedAt: 0,
        inputs: source.inputs.map((input) => ({ ...input, id: newId() })),
        stages: source.stages.map((stage) => ({
          ...stage,
          id: newId(),
          cards: stage.cards.map((card) => ({ ...card, id: newId(), slots: card.slots.map((slot) => ({ ...slot, id: newId() })) })),
        })),
      },
      scope,
    )
  }

  /**
   * A row dragged to a new place: on its own shelf, or onto the other one, which moves its file. Named by the
   * row it now stands before ('' for last) rather than by an index: two windows draw these shelves. Returns
   * why it could not land, or undefined.
   */
  place(id: string, from: string, to: string, before: string): string | undefined {
    if (!usableId(id)) return GONE
    const source = normalizeScope(from)
    const target = normalizeScope(to)
    if (source !== target) {
      const moved = this.move(id, source, target)
      if (moved) return moved
    }
    const directory = this.directoryOf(target)
    const standing = this.shelf(target)?.map((scenario) => scenario.id)
    if (!directory || !standing) return NOT_ORDERED
    if (!standing.includes(id)) return GONE
    const others = standing.filter((other) => other !== id)
    const found = before ? others.indexOf(before) : -1
    const order = [...others]
    order.splice(found >= 0 ? found : others.length, 0, id)
    try {
      writeAtomically(path.join(directory, ORDER_FILE), JSON.stringify({ order }, null, 4))
      return undefined
    } catch {
      return NOT_ORDERED
    }
  }

  private move(id: string, from: ScenarioScope, to: ScenarioScope): string | undefined {
    const fromDir = this.directoryOf(from)
    const toDir = this.directoryOf(to)
    const file = fromDir ? path.join(fromDir, `${id}.json`) : undefined
    if (!file || !fs.existsSync(file)) return GONE
    if (!toDir) return NOT_MOVED
    const landing = path.join(toDir, `${id}.json`)
    if (fs.existsSync(landing)) return TWIN
    try {
      fs.mkdirSync(toDir, { recursive: true })
      // Copied then removed: a repository and a home folder are on different disks often enough.
      fs.copyFileSync(file, landing)
      fs.rmSync(file)
      return undefined
    } catch (error) {
      this.log(`scenarios: could not move a scenario to the other shelf: ${String(error)}`)
      return NOT_MOVED
    }
  }
}
