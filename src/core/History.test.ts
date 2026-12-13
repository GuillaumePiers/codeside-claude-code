import * as fs from 'node:fs'
import * as path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { tempDir, writeJsonl } from './__fixtures__/fakeClaude'
import { claudeHome, conversationFiles, listConversations, projectDirectories, readPage, slugFor, transcriptFile } from './History'

describe('slugFor', () => {
  it('turns every character other than a letter or a digit into a hyphen', () => {
    expect(slugFor('/home/me/dev/ACC')).toBe('-home-me-dev-ACC')
    expect(slugFor('C:\\Users\\é x')).toBe('C--Users---x')
  })

  it('cuts a long path and adds a hash of it', () => {
    const long = '/' + 'a'.repeat(250)
    const slug = slugFor(long)
    expect(slug.slice(0, 200)).toBe('-' + 'a'.repeat(199))
    expect(slug.slice(200)).toMatch(/^-[0-9a-z]+$/)
    expect(slugFor(long + 'b')).not.toBe(slug)
    expect(slugFor(long)).toBe(slug)
  })
})

describe('transcripts on disk', () => {
  let home: string
  let project: string
  let folder: string
  const saved = process.env.CLAUDE_CONFIG_DIR

  beforeEach(() => {
    home = tempDir()
    project = fs.realpathSync(tempDir())
    folder = path.join(home, 'projects', slugFor(project))
    process.env.CLAUDE_CONFIG_DIR = home
  })

  afterEach(() => {
    if (saved === undefined) delete process.env.CLAUDE_CONFIG_DIR
    else process.env.CLAUDE_CONFIG_DIR = saved
    fs.rmSync(home, { recursive: true, force: true })
    fs.rmSync(project, { recursive: true, force: true })
  })

  const user = (text: unknown, extra: Record<string, unknown> = {}): Record<string, unknown> => ({
    type: 'user',
    uuid: `u-${Math.random()}`,
    message: { role: 'user', content: text },
    ...extra,
  })

  it('follows CLAUDE_CONFIG_DIR', () => {
    expect(claudeHome()).toBe(home)
  })

  it('finds no folder for a project without conversations', () => {
    expect(projectDirectories(project)).toEqual([])
    expect(listConversations(project)).toEqual([])
    expect(transcriptFile(project, 'abc')).toBeUndefined()
  })

  it('lists conversations newest first, with their titles and message counts', () => {
    writeJsonl(path.join(folder, 'old.jsonl'), [user('first question\nsecond line'), user('again')])
    writeJsonl(path.join(folder, 'new.jsonl'), [
      user([{ type: 'text', text: '@file.ts' }, { type: 'text', text: 'ignored' }]),
      user([{ type: 'tool_result', content: 'x' }]),
      user('<local-command-stdout>x</local-command-stdout>'),
      user('meta', { isMeta: true }),
      user('summary', { isCompactSummary: true }),
      user([{ type: 'text', text: '[Image #1]\nLook at this' }]),
      { type: 'ai-title', aiTitle: 'Named by the model' },
    ])
    writeJsonl(path.join(folder, 'empty.jsonl'), [{ type: 'system', subtype: 'init' }])
    writeJsonl(path.join(folder, 'named.jsonl'), [user('hello'), { type: 'custom-title', customTitle: '  Mine  ' }])
    const now = Date.now() / 1000
    fs.utimesSync(path.join(folder, 'old.jsonl'), now - 300, now - 300)
    fs.utimesSync(path.join(folder, 'new.jsonl'), now - 100, now - 100)
    fs.utimesSync(path.join(folder, 'named.jsonl'), now - 200, now - 200)
    fs.writeFileSync(path.join(folder, 'notes.txt'), 'not a transcript')

    const list = listConversations(project)
    expect(list.map(({ id, title, messages, titleSource }) => ({ id, title, messages, titleSource }))).toEqual([
      { id: 'new', title: 'Named by the model', messages: 2, titleSource: 'llm' },
      { id: 'named', title: 'Mine', messages: 1, titleSource: 'user' },
      { id: 'old', title: 'first question', messages: 2, titleSource: 'heuristic' },
    ])
    expect(listConversations(project, 1)).toHaveLength(1)
  })

  it('reads a transcript again only once it has changed', () => {
    const file = path.join(folder, 'live.jsonl')
    writeJsonl(file, [user('first question')])
    const at = Math.floor(Date.now() / 1000) - 60
    fs.utimesSync(file, at, at)
    const titles = () => listConversations(project).map(({ title, messages }) => ({ title, messages }))
    expect(titles()).toEqual([{ title: 'first question', messages: 1 }])

    fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace('first', 'other'))
    fs.utimesSync(file, at, at)
    expect(titles()).toEqual([{ title: 'first question', messages: 1 }])

    fs.appendFileSync(file, JSON.stringify(user('a second one')) + '\n' + JSON.stringify({ type: 'custom-title', customTitle: 'Renamed' }) + '\n')
    expect(titles()).toEqual([{ title: 'Renamed', messages: 2 }])
  })

  it('reads a title with quotes and escapes whole, and lists a conversation seen through a link once', () => {
    writeJsonl(path.join(folder, 'quoted.jsonl'), [user('hello'), { type: 'ai-title', aiTitle: 'Fix the "login" bug' }])
    const linked = path.join(tempDir(), 'linked')
    fs.symlinkSync(project, linked)
    const twin = path.join(home, 'projects', slugFor(linked))
    fs.mkdirSync(twin, { recursive: true })
    fs.copyFileSync(path.join(folder, 'quoted.jsonl'), path.join(twin, 'quoted.jsonl'))

    expect(listConversations(linked).map(({ id, title }) => ({ id, title }))).toEqual([{ id: 'quoted', title: 'Fix the "login" bug' }])
  })

  it('shortens a long first message at a word', () => {
    writeJsonl(path.join(folder, 'long.jsonl'), [user('word '.repeat(40))])
    const [entry] = listConversations(project)
    expect(entry.title.endsWith('…')).toBe(true)
    expect(entry.title.length).toBeLessThanOrEqual(80)
    expect(entry.title).not.toMatch(/\s…$/)
  })

  it('replays a transcript as stream events, page by page', () => {
    const file = path.join(folder, 'conv.jsonl')
    const events = Array.from({ length: 5 }, (_, i) => user(`m${i}`, { uuid: `id-${i}` }))
    writeJsonl(file, [
      ...events,
      { type: 'assistant', uuid: 'a-1', message: { model: 'claude-x', content: [{ type: 'text', text: 'hi' }] } },
      { type: 'system', subtype: 'compact_boundary', uuid: 'c-1' },
      { type: 'system', subtype: 'init' },
      user('hidden', { isCompactSummary: true }),
    ])
    fs.appendFileSync(file, 'not json\n{"type":"user", broken\n')

    const tail = readPage(file, undefined, 3)
    expect(tail.events.map((e) => e.uuid)).toEqual(['id-4', 'a-1', 'c-1'])
    expect(tail.cursor).toBe('id-4')
    expect(tail.model).toBe('claude-x')
    expect(tail.events[0].message).toEqual({ role: 'user', content: [{ type: 'text', text: 'm4' }] })

    const above = readPage(file, 'id-4', 3)
    expect(above.events.map((e) => e.uuid)).toEqual(['id-1', 'id-2', 'id-3'])
    expect(above.cursor).toBe('id-1')

    const first = readPage(file, 'id-1', 3)
    expect(first.events.map((e) => e.uuid)).toEqual(['id-0'])
    expect(first.cursor).toBeUndefined()
  })

  it("prefers the CLI's model record, which carries the context label, when it is the same model", () => {
    const file = path.join(folder, 'model.jsonl')
    const identity = (modelId: string): Record<string, unknown> => ({ type: 'attachment', attachment: { type: 'model', identity: { modelId } } })
    const answer = (model: string): Record<string, unknown> => ({ type: 'assistant', message: { model, content: [] } })

    writeJsonl(file, [identity('claude-x[1m]'), answer('claude-x')])
    expect(readPage(file).model).toBe('claude-x[1m]')

    writeJsonl(file, [identity('claude-x[1m]'), answer('claude-y')])
    expect(readPage(file).model).toBe('claude-y')

    writeJsonl(file, [identity('claude-z'), answer('<synthetic>')])
    expect(readPage(file).model).toBe('claude-z')

    writeJsonl(file, [user('no model')])
    expect(readPage(file).model).toBe('')
  })

  it('names the files to trash, and nothing for an id that could climb out', () => {
    writeJsonl(path.join(folder, 'abc.jsonl'), [user('x')])
    expect(conversationFiles(project, 'abc')).toEqual([path.join(folder, 'abc.jsonl')])
    fs.mkdirSync(path.join(folder, 'abc'))
    expect(conversationFiles(project, 'abc')).toEqual([path.join(folder, 'abc.jsonl'), path.join(folder, 'abc')])
    expect(conversationFiles(project, '../abc')).toEqual([])
    expect(conversationFiles(project, 'missing')).toEqual([])
  })
})
