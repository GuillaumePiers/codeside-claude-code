import * as fs from 'node:fs'
import * as path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import type { Scenario } from '../../../webview/src/protocol'
import { MAX_STAGE_REPEAT } from '../../../webview/src/scenarios/rules'
import { tempDir } from '../__fixtures__/fakeClaude'
import { GONE, ORDER_FILE, ScenarioStore, TWIN, newId, usableId } from './ScenarioStore'

const scenario = (name = 'Round', id = ''): Partial<Scenario> => ({
  id,
  name,
  stages: [{ id: 's1', title: 'Look', repeat: 1, untilDone: false, cards: [{ id: 'c1', title: 'Read', prompt: 'read {{file}}', slots: [], dod: '', after: '', model: '', effort: '', permissionMode: '' }] }],
  inputs: [{ id: 'i1', name: 'file', label: 'File', placeholder: '', required: false }],
})

describe('ScenarioStore', () => {
  let project: string
  let store: ScenarioStore

  beforeEach(() => {
    project = tempDir()
    store = new ScenarioStore(project, path.join(project, 'home'))
  })

  afterEach(() => {
    fs.rmSync(project, { recursive: true, force: true })
  })

  const onTheShelf = (): number => (store.shelf('project') ?? []).length
  const names = (shelf: Scenario[] | undefined): string[] => (shelf ?? []).map((s) => s.name)
  const three = async (): Promise<Scenario[]> => {
    const saved: Scenario[] = []
    for (const name of ['One', 'Two', 'Three']) {
      saved.push(store.save(scenario(name), 'project')!)
      await new Promise((resolve) => setTimeout(resolve, 3))
    }
    return saved
  }

  it('gives back a scenario as it was written down, its shelf not written into the file', () => {
    const stored = store.save(scenario(), 'project')!
    const read = store.find(stored.id, 'project')!
    expect(read.name).toBe('Round')
    expect(read.stages[0]?.cards[0]?.prompt).toBe('read {{file}}')
    expect(read.scope).toBe('project')
    const text = fs.readFileSync(path.join(store.projectDirectory()!, `${stored.id}.json`), 'utf8')
    expect(text).not.toContain('scope')
    // The original's layout: four spaces, every field, an absent list as null.
    expect(text).toContain('\n    "version": 1,')
    expect(text).toContain('"each": null')
  })

  it('gives an identifier and dates to a scenario that has none', () => {
    const stored = store.save(scenario(), 'project')!
    expect(usableId(stored.id)).toBe(true)
    expect(stored.createdAt).toBeGreaterThan(0)
    expect(stored.updatedAt).toBeGreaterThan(0)
  })

  it('shares no identifier between a copy and what it was copied from', () => {
    const stored = store.save(scenario(), 'project')!
    const copy = store.duplicate(stored.id, 'project')!
    expect(copy.id).not.toBe(stored.id)
    expect(copy.stages[0]?.id).not.toBe(stored.stages[0]?.id)
    expect(copy.stages[0]?.cards[0]?.id).not.toBe(stored.stages[0]?.cards[0]?.id)
    expect(copy.inputs[0]?.id).not.toBe(stored.inputs[0]?.id)
    expect(copy.name).toBe('Round copy')
    expect(onTheShelf()).toBe(2)
  })

  it('takes the file with it on delete', () => {
    const stored = store.save(scenario(), 'project')!
    expect(store.delete(stored.id, 'project')).toBe(true)
    expect(store.find(stored.id, 'project')).toBeUndefined()
    expect(store.delete(stored.id, 'project')).toBe(false)
  })

  it('leaves an unreadable file out rather than failing', () => {
    store.save(scenario(), 'project')
    fs.writeFileSync(path.join(store.projectDirectory()!, 'broken.json'), '{ this is not json')
    expect(onTheShelf()).toBe(1)
  })

  it('repairs a pass count out of range on the way in', () => {
    const stored = store.save(scenario(), 'project')!
    const file = path.join(store.projectDirectory()!, `${stored.id}.json`)
    fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace('"repeat": 1', '"repeat": 400'))
    expect(store.find(stored.id, 'project')?.stages[0]?.repeat).toBe(MAX_STAGE_REPEAT)
  })

  it('never puts an identifier that is not a name into a path', () => {
    expect(usableId(newId())).toBe(true)
    expect(usableId('round-two_3')).toBe(true)
    for (const bad of ['..', '../../etc/passwd', '..\\..\\accounts', 'run.json', '', 'a'.repeat(65)]) expect(usableId(bad), bad).toBe(false)
    const stored = store.save(scenario('Round', '../escaped'), 'project')!
    expect(usableId(stored.id)).toBe(true)
    expect(fs.readdirSync(store.projectDirectory()!)).toEqual([`${stored.id}.json`])
    expect(store.delete('../..', 'project')).toBe(false)
  })

  it('tells a shelf never made from one under a folder that is gone', () => {
    expect(store.shelf('project')).toEqual([])
    expect(new ScenarioStore(path.join(project, 'gone-with-the-branch'), project).shelf('project')).toBeUndefined()
  })

  it('puts a dragged row before its new neighbour, last when there is none or it is gone', async () => {
    const [one, , last] = await three()
    expect(store.place(last.id, 'project', 'project', one.id)).toBeUndefined()
    expect(names(store.shelf('project'))).toEqual(['Three', 'One', 'Two'])
    expect(store.place(last.id, 'project', 'project', '')).toBeUndefined()
    expect(names(store.shelf('project'))).toEqual(['One', 'Two', 'Three'])
    expect(store.place(one.id, 'project', 'project', 'deleted-meanwhile')).toBeUndefined()
    expect(names(store.shelf('project'))).toEqual(['Two', 'Three', 'One'])
  })

  it('puts a scenario the order does not name after it, and never reads the order as a scenario', async () => {
    const [one, , last] = await three()
    store.place(last.id, 'project', 'project', one.id)
    store.save(scenario('Four'), 'project')
    expect(names(store.shelf('project'))).toEqual(['Three', 'One', 'Two', 'Four'])
    expect(fs.existsSync(path.join(store.projectDirectory()!, ORDER_FILE))).toBe(true)
  })

  it('costs the places and not the rows when the order will not parse', async () => {
    await three()
    fs.writeFileSync(path.join(store.projectDirectory()!, ORDER_FILE), '{ not json')
    expect(names(store.shelf('project'))).toEqual(['One', 'Two', 'Three'])
  })

  it('carries a row dragged onto the other shelf with its file, unchanged', async () => {
    const [one, two] = await three()
    const mine = store.save(scenario('Mine'), 'user')!
    const before = fs.readFileSync(path.join(store.projectDirectory()!, `${two.id}.json`), 'utf8')
    expect(store.place(two.id, 'project', 'user', mine.id)).toBeUndefined()
    expect(names(store.shelf('project'))).toEqual(['One', 'Three'])
    expect(names(store.shelf('user'))).toEqual(['Two', 'Mine'])
    expect(fs.readFileSync(path.join(store.userDirectory(), `${two.id}.json`), 'utf8')).toBe(before)
    expect(store.find(two.id, 'user')?.scope).toBe('user')
    expect(store.find(one.id, 'user')).toBeUndefined()
  })

  it('refuses a move onto a shelf that holds the same identifier, and a row on neither shelf', () => {
    const shared = store.save(scenario('Shared'), 'project')!
    fs.mkdirSync(store.userDirectory(), { recursive: true })
    fs.writeFileSync(
      path.join(store.userDirectory(), `${shared.id}.json`),
      fs.readFileSync(path.join(store.projectDirectory()!, `${shared.id}.json`), 'utf8').replace('Shared', 'Own copy'),
    )
    expect(store.place(shared.id, 'project', 'user', '')).toBe(TWIN)
    expect(store.find(shared.id, 'project')?.name).toBe('Shared')
    expect(store.find(shared.id, 'user')?.name).toBe('Own copy')
    expect(store.place('nobody', 'project', 'user', '')).toBe(GONE)
    expect(store.place('../..', 'project', 'project', '')).toBe(GONE)
  })

  it('moves a scenario saved onto the other shelf rather than copying it', () => {
    const stored = store.save(scenario(), 'project')!
    store.save(stored, 'user')
    expect(store.find(stored.id, 'project')).toBeUndefined()
    expect(store.find(stored.id, 'user')?.name).toBe('Round')
  })
})
