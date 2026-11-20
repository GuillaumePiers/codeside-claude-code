import * as fs from 'node:fs'
import * as path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { tempDir } from '../__fixtures__/fakeClaude'
import { CORPUS_DIR, REFRESH_INTERVAL_MS, SESSIONS_FILE, SearchIndex } from './SearchIndex'

const line = (kind: string, uuid: string, text: string, at = '2026-08-14T09:12:00.000Z', parent?: string | null): string =>
  `${JSON.stringify({
    ...(parent !== undefined ? { parentUuid: parent } : {}),
    type: kind,
    uuid,
    timestamp: at,
    message: { role: kind, content: [{ type: 'text', text }] },
  })}\n`
const raw = (value: unknown): string => `${JSON.stringify(value)}\n`

describe('SearchIndex', () => {
  let home: string
  let transcripts: string
  let store: string

  beforeEach(() => {
    home = tempDir()
    transcripts = path.join(home, 'transcripts')
    store = path.join(home, 'index')
    fs.mkdirSync(transcripts)
  })

  afterEach(() => {
    fs.rmSync(home, { recursive: true, force: true })
  })

  const transcript = (id: string, ...lines: string[]): string => {
    const file = path.join(transcripts, `${id}.jsonl`)
    fs.writeFileSync(file, lines.join(''))
    return file
  }
  const listed = (): string[] => fs.readdirSync(transcripts).filter((name) => name.endsWith('.jsonl')).map((name) => path.join(transcripts, name))
  const index = (): SearchIndex => new SearchIndex(store, listed)
  const uuids = (found: { hits: { message: { uuid: string } }[] }): string[] => found.hits.map((hit) => hit.message.uuid)

  /**
   * The copy made unwritable - a full disk, a file held by an antivirus - by a folder standing in its
   * place: read-only rights do not stop root, which the CI runs as. Returns how to put the file back.
   */
  const breakCopy = (copy: string): (() => void) => {
    const kept = fs.readFileSync(copy)
    fs.rmSync(copy)
    fs.mkdirSync(copy)
    return () => {
      fs.rmSync(copy, { recursive: true })
      fs.writeFileSync(copy, kept)
    }
  }

  it('finds the words of every conversation', async () => {
    transcript('a', line('user', 'u1', 'the meters do not shrink'), line('assistant', 'a1', 'I will let them give way'))
    transcript('b', line('user', 'u2', 'почему баланс не показывается'))
    const searched = index()
    expect(await searched.refresh({ force: true })).toBe(true)
    expect(searched.size).toBe(3)
    const found = searched.search('баланс')
    expect(uuids(found)).toEqual(['u2'])
    expect(found.hits[0]?.message.conversation).toBe('b')
  })

  it('reads a transcript that grew from where the reading stopped, a half-written line included later', async () => {
    const file = transcript('a', line('user', 'u1', 'first words'))
    const searched = index()
    await searched.refresh({ force: true })
    expect(searched.size).toBe(1)

    fs.appendFileSync(file, line('assistant', 'a1', 'second words'))
    fs.appendFileSync(file, '{"type":"user","uuid":"u9","message":{"content":')
    expect(await searched.refresh({ force: true })).toBe(true)
    expect(searched.size).toBe(2)
    expect(uuids(searched.search('second'))).toEqual(['a1'])

    fs.appendFileSync(file, '"unfinished"}}\n')
    expect(await searched.refresh({ force: true })).toBe(true)
    expect(searched.size).toBe(3)
    expect(uuids(searched.search('unfinished'))).toEqual(['u9'])
  })

  it('reads lines longer than a chunk, and words beyond plain ASCII cut between chunks', async () => {
    const long = `${'é'.repeat(5_000)} needle ${'ж'.repeat(200_000)}`
    transcript('a', line('user', 'u1', long), line('user', 'u2', 'after the long one'))
    const searched = index()
    await searched.refresh({ force: true })
    expect(uuids(searched.search('needle'))).toEqual(['u1'])
    expect(uuids(searched.search('after'))).toEqual(['u2'])
  })

  it('is read back from the copy on disk at the next start', async () => {
    transcript('a', line('user', 'u1', 'kept on disk'), raw({ type: 'ai-title', aiTitle: 'Disk talk', sessionId: 'a' }))
    await index().refresh({ force: true })

    fs.rmSync(path.join(transcripts, 'a.jsonl'))
    const again = new SearchIndex(store, () => [])
    expect(again.size).toBe(1)
    expect(again.titleOf('a')).toBe('Disk talk')

    expect(await again.refresh({ force: true })).toBe(true)
    expect(again.size).toBe(0)
  })

  it('does not count a failed write of the copy as written', async () => {
    const file = transcript('a', line('user', 'u1', 'first words'))
    const searched = index()
    await searched.refresh({ force: true })

    const repair = breakCopy(path.join(store, 'a.jsonl'))
    fs.appendFileSync(file, line('assistant', 'a1', 'words that failed to reach the disk'))
    expect(await searched.refresh({ force: true })).toBe(true)
    expect(searched.size).toBe(2)

    repair()
    const again = index()
    expect(again.size).toBe(1)
    expect(await again.refresh({ force: true })).toBe(true)
    expect(again.size).toBe(2)
    expect(uuids(again.search('failed'))).toEqual(['a1'])
  })

  it('rewrites a copy behind the words on the next refresh', async () => {
    const file = transcript('a', line('user', 'u1', 'first words'))
    const searched = index()
    await searched.refresh({ force: true })

    const repair = breakCopy(path.join(store, 'a.jsonl'))
    fs.appendFileSync(file, line('assistant', 'a1', 'second words'))
    await searched.refresh({ force: true })
    repair()
    await searched.refresh({ force: true })

    const again = new SearchIndex(store, () => [])
    expect(again.size).toBe(2)
    expect(uuids(again.search('second'))).toEqual(['a1'])
  })

  it('reads a rewritten transcript afresh', async () => {
    const file = transcript('a', line('user', 'u1', 'old words that will go'), line('user', 'u2', 'and these'))
    const searched = index()
    await searched.refresh({ force: true })
    expect(searched.size).toBe(2)

    fs.writeFileSync(file, line('user', 'u3', 'brand new'))
    expect(await searched.refresh({ force: true })).toBe(true)
    expect(searched.size).toBe(1)
    expect(searched.search('old').hits).toEqual([])
  })

  it('leaves out the turns a rewind took out', async () => {
    const file = transcript(
      'a',
      line('user', 'u1', 'kept question', undefined, null),
      line('assistant', 'a1', 'kept answer', undefined, 'u1'),
      line('user', 'u2', 'dropped question', undefined, 'a1'),
      line('assistant', 'a2', 'dropped answer', undefined, 'u2'),
    )
    const searched = index()
    await searched.refresh({ force: true })
    expect(uuids(searched.search('dropped')).sort()).toEqual(['a2', 'u2'])

    fs.appendFileSync(file, raw({ type: 'last-prompt', leafUuid: 'a1', rewound: true }) + line('user', 'u3', 'new question', undefined, 'a1'))
    await searched.refresh({ force: true })
    expect(searched.search('dropped').hits).toEqual([])
    expect(uuids(searched.search('question')).sort()).toEqual(['u1', 'u3'])
    expect(new SearchIndex(store, () => []).search('dropped').hits).toEqual([])
  })

  it("titles a conversation by the model's name, else its first words", async () => {
    transcript('a', line('user', 'u1', 'Fix the search button in compact layout please'))
    transcript('b', line('user', 'u2', 'hi'), raw({ type: 'ai-title', aiTitle: 'Named by the model', sessionId: 'b' }))
    const searched = index()
    await searched.refresh({ force: true })
    expect(searched.titleOf('a')).toBe('Fix the search button in compact layout please')
    expect(searched.titleOf('b')).toBe('Named by the model')
    expect(searched.titleSourceOf('b')).toBe('llm')
  })

  it("puts the person's name above the model's, and keeps it on disk", async () => {
    transcript(
      'c',
      line('user', 'u3', 'hi'),
      raw({ type: 'ai-title', aiTitle: 'Named by the model', sessionId: 'c' }),
      raw({ type: 'custom-title', customTitle: 'Named by me', sessionId: 'c' }),
    )
    await index().refresh({ force: true })
    const reopened = index()
    expect(reopened.titleOf('c')).toBe('Named by me')
    expect(reopened.titleSourceOf('c')).toBe('user')
  })

  it('titles a conversation opened by a command after the command', async () => {
    transcript('d', raw({ type: 'user', uuid: 'u1', message: { content: '<command-name>/deploy</command-name><command-args>staging</command-args>' } }))
    const searched = index()
    await searched.refresh({ force: true })
    expect(searched.titleOf('d')).toBe('/deploy staging')
    expect(searched.lookup('d', 'u1')?.text).toBe('/deploy staging')
  })

  it('writes the conversations as text for the model, one header per message', async () => {
    transcript('a', line('user', 'u1', 'Кнопка поиска', '2026-08-14T09:12:00.000Z'), line('assistant', 'a1', 'Looked at it', '2026-08-14T09:13:00.000Z'))
    const searched = index()
    await searched.refresh({ force: true })
    const corpus = searched.corpus()
    expect(corpus).toBe(path.join(store, CORPUS_DIR))
    const text = fs.readFileSync(path.join(corpus, 'a.txt'), 'utf8')
    expect(text).toContain('# Кнопка поиска\n# conversation a\n')
    expect(text).toContain('## u1 2026-08-14T09:12:00Z you\nКнопка поиска\n')
    expect(text).toContain('## a1 2026-08-14T09:13:00Z claude\nLooked at it\n')
    const sessions = fs.readFileSync(path.join(corpus, SESSIONS_FILE), 'utf8')
    expect(sessions).toContain('a | ')
    expect(sessions).toContain('| 2 | Кнопка поиска')

    // A conversation gone from the transcripts leaves the corpus too.
    fs.rmSync(path.join(transcripts, 'a.jsonl'))
    await searched.refresh({ force: true })
    searched.corpus()
    expect(fs.existsSync(path.join(corpus, 'a.txt'))).toBe(false)
  })

  it('does not refresh again within its interval unless forced', async () => {
    transcript('a', line('user', 'u1', 'words'))
    const searched = index()
    expect(await searched.refresh({ now: 10_000 })).toBe(true)
    transcript('b', line('user', 'u2', 'more'))
    expect(await searched.refresh({ now: 10_500 })).toBe(false)
    expect(await searched.refresh({ now: 10_000 + REFRESH_INTERVAL_MS })).toBe(true)
    expect(searched.size).toBe(2)
  })

  it('works in memory only when it has no folder', async () => {
    transcript('a', line('user', 'u1', 'memory only'))
    const searched = new SearchIndex(undefined, listed)
    await searched.refresh({ force: true })
    expect(uuids(searched.search('memory'))).toEqual(['u1'])
    expect(fs.existsSync(store)).toBe(false)
  })
})
