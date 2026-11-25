import * as fs from 'node:fs'
import * as path from 'node:path'
import { describe, expect, it } from 'vitest'
import { tempDir } from './__fixtures__/fakeClaude'
import { FOOTPRINT_DAYS, Footprints, MAX_FOOTPRINT_BYTES, turnsHeld } from './Footprints'
import type { SettledFile } from './TurnFootprint'

const T1 = '11111111-1111-4111-8111-111111111111'
const T2 = '22222222-2222-4222-8222-222222222222'
const file: SettledFile = { path: '/p/a.txt', added: 1, removed: 1, edits: [{ kind: 'patch', hunks: [{ oldStart: 1, newStart: 1, lines: ['-a', '+b'] }] }] }

const prompt = (uuid: string, text = 'hi') => ({ type: 'user', uuid, message: { role: 'user', content: text } })
const answer = (n: number) => ({ type: 'assistant', uuid: `a${n}`, message: { content: [{ type: 'text', text: 'ok' }] } })
const toolResult = { type: 'user', uuid: 'r1', message: { content: [{ type: 'tool_result', tool_use_id: 't', content: 'done' }] } }

describe('Footprints', () => {
  it('puts a turn\'s line back before the person\'s next message, or at the end', () => {
    const store = new Footprints(tempDir())
    store.keep(T1, [file])
    store.keep(T2, [{ ...file, path: '/p/b.txt' }])
    const played = store.withFootprints([prompt(T1), answer(1), toolResult, { ...prompt('meta-1-0000'), isMeta: true }, answer(2), prompt(T2), answer(3)])
    expect(played.map((event) => (event.type === 'files_settled' ? `settled:${String(event.turn)}` : String(event.uuid)))).toEqual([
      T1, 'a1', 'r1', 'meta-1-0000', 'a2', `settled:${T1}`, T2, 'a3', `settled:${T2}`,
    ])
    expect(played[5]).toEqual({ type: 'files_settled', turn: T1, files: [file] })
  })

  it('leaves a replay with no footprints as it is', () => {
    const events = [prompt(T1), answer(1)]
    expect(new Footprints(tempDir()).withFootprints(events)).toEqual(events)
  })

  it('keeps the figures without the edits past the cap, and refuses a name that is not one', () => {
    const dir = tempDir()
    const store = new Footprints(dir)
    store.keep(T1, [{ path: '/p/big.txt', added: 1, removed: 0, created: true, edits: [{ kind: 'create', content: 'x'.repeat(MAX_FOOTPRINT_BYTES) }] }])
    expect(store.read(T1)).toEqual([{ path: '/p/big.txt', added: 1, removed: 0, created: true }])
    store.keep('../escape', [file])
    expect(fs.readdirSync(dir)).toEqual([`${T1}.json`])
  })

  it('names the turns another transcript still holds, a fork\'s', () => {
    const dir = tempDir()
    fs.writeFileSync(path.join(dir, 'fork.jsonl'), `${JSON.stringify(prompt(T1))}\n`)
    fs.writeFileSync(path.join(dir, 'notes.txt'), JSON.stringify(prompt(T2)))
    expect(turnsHeld([dir, path.join(dir, 'missing')], [T1, T2])).toEqual(new Set([T1]))
    expect(turnsHeld([dir], [])).toEqual(new Set())
  })

  it('forgets the turns of a deleted conversation, and the old ones', () => {
    const dir = tempDir()
    const store = new Footprints(dir)
    store.keep(T1, [file])
    store.keep(T2, [file])
    store.forget([T1])
    expect(store.read(T1)).toBeUndefined()
    const old = (Date.now() - (FOOTPRINT_DAYS + 1) * 24 * 3_600_000) / 1000
    fs.utimesSync(path.join(dir, `${T2}.json`), old, old)
    store.prune()
    expect(fs.readdirSync(dir)).toEqual([])
  })
})
