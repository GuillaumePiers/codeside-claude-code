import { describe, expect, it } from 'vitest'
import { SNIPPET_WINDOW, TextIndex, withinEdits, wordsOf } from './TextIndex'
import type { IndexedMessage, Speaker } from './TranscriptText'

const message = (uuid: string, text: string, at = 0, conversation = 'c1', speaker: Speaker = 'you'): IndexedMessage => ({
  conversation,
  uuid,
  at,
  speaker,
  text,
})

const messages = [
  message('1', 'Кнопка поиска в компактной раскладке налезает на Send', 10),
  message('2', 'Looked at composer.module.css: the meters do not shrink, so the oldestEventUuid moved.', 20, 'c1', 'claude'),
  message('3', 'почему баланс Deepgram не показывается с ключом Member?', 30, 'c2'),
  message('4', 'Balance needs an Owner or Admin key; a Member key transcribes fine.', 40, 'c2', 'claude'),
  message('5', 'Ещё раз про баланс: с ключом Owner всё видно', 50, 'c2'),
]

const index = new TextIndex(messages)
const uuids = (found: { hits: { message: IndexedMessage }[] }): string[] => found.hits.map((hit) => hit.message.uuid)
const painted = (hit: { snippet: string; spans: [number, number][] }): string[] => hit.spans.map(([a, b]) => hit.snippet.slice(a, b))

describe('TextIndex', () => {
  it('cuts words the same way the panel cuts them', () => {
    const terms = wordsOf('oldestEventUuid utf8 HTTPServer snake_case Ёлка café').map((word) => word.term)
    expect(terms).toEqual(expect.arrayContaining(['oldesteventuuid', 'oldest', 'event', 'uuid', 'utf', '8', 'http', 'server', 'snake', 'case', 'елка', 'cafe']))
  })

  it('finds an exact word, best first', () => {
    const found = index.search('баланс')
    expect(uuids(found)).toEqual(['3', '5'])
    expect(found.terms.map((term) => term.term)).toEqual(['баланс'])
  })

  it('finds a half-typed word by its beginning', () => {
    const found = index.search('deepgr')
    expect(uuids(found)).toEqual(['3'])
    expect(found.terms.map((term) => term.term)).toContain('deepgram')
  })

  it('finds the word a typo meant', () => {
    expect(uuids(index.search('deepgarm'))).toEqual(['3'])
    expect(uuids(index.search('transcribs fine'))).toEqual(['4'])
  })

  it('finds the other forms of an inflected word by its stem', () => {
    const inflected = new TextIndex([
      message('7', 'fork стартовал с умолчаний, а не наследовал модель родительской вкладки', 70),
      message('8', 'наследование модели решили отложить', 80),
      message('9', 'про модели ни слова', 90),
    ])
    expect(uuids(inflected.search('fork наследует модель'))).toEqual(['7'])
    expect(uuids(inflected.search('наследует')).sort()).toEqual(['7', '8'])
    expect(inflected.search('наследование').hits[0]?.message.uuid).toBe('8')
  })

  it('does not look for typos in a short word', () => {
    expect(index.search('cat').hits).toEqual([])
  })

  it('wants every word of the query', () => {
    expect(uuids(index.search('member key admin'))).toEqual(['4'])
    expect(index.search('member nonexistentword').hits).toEqual([])
  })

  it('finds a part of a code name', () => {
    expect(uuids(index.search('event uuid'))).toEqual(['2'])
  })

  it('wants a quoted phrase as written', () => {
    expect(uuids(index.search('"member key"'))).toEqual(['4'])
    expect(index.search('"key member"').hits).toEqual([])
    expect(uuids(index.search('«ключом Member»'))).toEqual(['3'])
  })

  it('keeps the search to one conversation', () => {
    expect(index.search('баланс', { conversation: 'c1', onlyThatChat: true }).hits).toEqual([])
    expect(uuids(index.search('баланс', { conversation: 'c2', onlyThatChat: true }))).toEqual(['3', '5'])
    // A tab with no conversation yet has nothing in "this chat".
    expect(index.search('баланс', { onlyThatChat: true }).hits).toEqual([])
  })

  it('counts both scopes in one search, before the list is cut', () => {
    const everywhere = index.search('баланс', { conversation: 'c2' })
    expect([everywhere.total, everywhere.chatTotal, everywhere.conversations]).toEqual([2, 2, 1])
    expect(uuids(everywhere)).toEqual(['3', '5'])

    const inC1 = index.search('баланс', { conversation: 'c1' })
    expect([inC1.total, inC1.chatTotal]).toEqual([2, 0])

    const capped = index.search('баланс', { limit: 1 })
    expect([capped.hits.length, capped.total]).toEqual([1, 2])
  })

  it('finds nothing for nothing asked', () => {
    expect(index.search('').hits).toEqual([])
    expect(index.search('  -- ').hits).toEqual([])
  })

  it('paints the matched words in the snippet', () => {
    const hit = index.search('member').hits.find((h) => h.message.uuid === '4')!
    expect(hit.snippet).toBe(hit.message.text)
    expect(painted(hit)).toEqual(['Member'])
  })

  it('cuts a long message around the first match, on a word', () => {
    const long = `${'word '.repeat(80)}needle in the middle ${'tail '.repeat(80)}`
    const hit = new TextIndex([message('9', long)]).search('needle').hits[0]
    expect(hit.snippet.startsWith('…word ')).toBe(true)
    expect(hit.snippet.endsWith(' tail…')).toBe(true)
    expect(hit.snippet.length).toBeLessThanOrEqual(SNIPPET_WINDOW + 2)
    expect(painted(hit)).toEqual(['needle'])
  })

  it('paints the typed part of a word found by its beginning, the whole of one found by a typo', () => {
    const begun = index.search('deepgr')
    expect(painted(begun.hits[0])).toEqual(['Deepgr'])
    expect(begun.terms).toEqual([{ term: 'deepgram', paint: 6 }])
    expect(painted(index.search('deepgarm').hits[0])).toEqual(['Deepgram'])
  })

  it('paints a part of a code name only as far as it was typed', () => {
    const hit = new TextIndex([message('9', 'the useSelection hook and the UserCard chip')]).search('use').hits[0]
    expect(painted(hit)).toEqual(['use', 'Use'])
  })

  it('wants the letters as typed under Match case', () => {
    const cased = new TextIndex([message('10', 'a Member key transcribes fine'), message('11', 'every member of the team has one')])
    expect(uuids(cased.search('member')).sort()).toEqual(['10', '11'])
    expect(uuids(cased.search('member', { matchCase: true }))).toEqual(['11'])
    expect(uuids(cased.search('Member', { matchCase: true }))).toEqual(['10'])
    expect(cased.search('Membre', { matchCase: true }).hits).toEqual([])
    expect(cased.search('Member', { matchCase: true }).terms).toEqual([{ term: 'member', paint: 6, text: 'Member' }])
  })

  it('wants a word of its own under Whole words', () => {
    expect(uuids(index.search('event'))).toEqual(['2'])
    expect(index.search('event', { wholeWords: true }).hits).toEqual([])
    expect(index.search('deepgr', { wholeWords: true }).hits).toEqual([])
    expect(index.search('deepgarm', { wholeWords: true }).hits).toEqual([])
    expect(uuids(index.search('moved', { wholeWords: true }))).toEqual(['2'])
    expect(index.search('moved', { wholeWords: true }).terms).toEqual([{ term: 'moved', paint: 5, whole: true }])
  })

  it('counts edits the way a typo is made', () => {
    expect(withinEdits('deepgram', 'deepgarm', 1)).toBe(true)
    expect(withinEdits('balance', 'balence', 1)).toBe(true)
    expect(withinEdits('balance', 'ballance!', 1)).toBe(false)
    expect(withinEdits('kitten', 'sitting', 3)).toBe(true)
    expect(withinEdits('kitten', 'sitting', 2)).toBe(false)
  })
})
