// The page paints the words this index names: both sides must cut and fold words by the one rule.
import { foldWord, wordsOf, type WordSpan } from '../../../webview/src/feed/searchText'
import type { IndexedMessage } from './TranscriptText'

export { foldWord, wordsOf }

/** One matched term as the feed paints it - see PaintedTerm in webview/src/protocol.ts. */
export interface Painted {
  term: string
  /** How many of its characters the query accounts for. */
  paint: number
  /** Under Match case, what those characters have to be, exactly as typed. */
  text?: string
  /** Under Whole words, only a run of its own counts. */
  whole?: boolean
}

/** A message that matched, with what to show of it. */
export interface Hit {
  message: IndexedMessage
  score: number
  snippet: string
  /** Where the matched words stand in the snippet, as [start, end) pairs. */
  spans: [number, number][]
}

/** The answer to one query, with both scopes counted before the list is cut to its limit. */
export interface Found {
  hits: Hit[]
  terms: Painted[]
  /** Matches anywhere in the project. */
  total: number
  /** Matches in the conversation the window was opened over. */
  chatTotal: number
  /** In how many conversations the project's matches stand. */
  conversations: number
}

const NOTHING: Found = { hits: [], terms: [], total: 0, chatTotal: 0, conversations: 0 }

/** How many characters of [token] are painted, or undefined when the switches turn it away. */
export const paintOf = (token: WordSpan, painted: Painted, text: string): number | undefined => {
  if (painted.whole && !token.whole) return undefined
  const length = Math.min(painted.paint, token.end - token.start)
  const typed = painted.text
  if (typed !== undefined) {
    const n = Math.min(typed.length, length)
    if (text.slice(token.start, token.start + n) !== typed.slice(0, n)) return undefined
  }
  return length
}

const K1 = 1.2
const B = 0.6
const EXACT = 1.0
const PREFIX = 0.75
const FUZZY = 0.5
const STEM = 0.4
/** From six letters a word has an ending worth cutting; the stem keeps at least five, minus at most three. */
const STEM_MIN = 6
const STEM_KEEP = 5
const STEM_CUT = 3
/** A one-letter word begins half the vocabulary. */
const PREFIX_MIN = 2
const PREFIX_LIMIT = 400
/** Below four letters an edit makes another word rather than a typo. */
const FUZZY_MIN = 4
const FUZZY_TWO_MIN = 7

/** A word of the query: folded, for the index, and as typed, for Match case. */
export interface QueryWord {
  term: string
  raw: string
}

interface Phrase {
  folded: string
  raw: string
  words: QueryWord[]
}

const QUOTED = /["«»“”„]([^"«»“”„]+)["«»“”„]/g

/** A query's words - whole runs only: "UserCard" typed is one word to find, not it and its halves. */
const queryWords = (text: string): QueryWord[] =>
  wordsOf(text)
    .filter((word) => word.whole)
    .map((word) => ({ term: word.term, raw: text.slice(word.start, word.end) }))

export const parseQuery = (text: string): { words: QueryWord[]; phrases: Phrase[] } => {
  const phrases = [...text.matchAll(QUOTED)]
    .map((match) => (match[1] ?? '').trim())
    .map((raw) => ({ folded: foldWord(raw), raw, words: queryWords(raw) }))
    .filter((phrase) => phrase.folded.length > 0)
  const seen = new Set<string>()
  const words = queryWords(text.replace(QUOTED, ' ')).filter((word) => {
    const key = `${word.term}\u0000${word.raw}`
    if (seen.has(key)) return false
    seen.add(key)
    return true
  })
  return { words, phrases }
}

/** Damerau-Levenshtein distance, bounded: only ever "within [limit]" or not. */
export const withinEdits = (a: string, b: string, limit: number): boolean => {
  if (a === b) return true
  const gap = a.length - b.length
  if (gap > limit || gap < -limit) return false
  if (a.length === 0 || b.length === 0) return true

  let twoBack: number[] | undefined
  let previous = Array.from({ length: b.length + 1 }, (_, j) => j)
  let current = new Array<number>(b.length + 1).fill(0)

  for (let i = 1; i <= a.length; i++) {
    current[0] = i
    let best = i
    for (let j = 1; j <= b.length; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1
      let value = Math.min(previous[j] + 1, current[j - 1] + 1, previous[j - 1] + cost)
      if (twoBack && i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) value = Math.min(value, twoBack[j - 2] + 1)
      current[j] = value
      if (value < best) best = value
    }
    if (best > limit) return false
    const recycled = twoBack ?? new Array<number>(b.length + 1).fill(0)
    twoBack = previous
    previous = current
    current = recycled
  }
  return previous[b.length] <= limit
}

/** How much of the text is shown around the first matched word, and how much of it stands before. */
export const SNIPPET_WINDOW = 220
const SNIPPET_LEAD = 70
const ELLIPSIS = '…'

const spansWithin = (
  text: string,
  tokens: WordSpan[],
  matched: Map<string, Painted>,
  start: number,
  end: number,
  shift: number,
): [number, number][] => {
  const spans: [number, number][] = []
  for (const token of tokens) {
    if (token.start < start || token.end > end) continue
    const painted = matched.get(token.term)
    if (!painted) continue
    const length = paintOf(token, painted, text)
    if (length === undefined) continue
    const from = token.start + shift
    const to = from + length
    const last = spans[spans.length - 1]
    if (last && last[0] <= from && to <= last[1]) continue
    spans.push([from, to])
  }
  return spans
}

/** The text around the first matched word, cut on words, and where the matched words stand in it. */
export const snippetAround = (text: string, matched: Map<string, Painted>): { snippet: string; spans: [number, number][] } => {
  const tokens = wordsOf(text)
  const first = tokens.find((token) => {
    const painted = matched.get(token.term)
    return painted !== undefined && paintOf(token, painted, text) !== undefined
  })
  if (text.length <= SNIPPET_WINDOW) return { snippet: text, spans: spansWithin(text, tokens, matched, 0, text.length, 0) }

  let start = first ? Math.max(0, first.start - SNIPPET_LEAD) : 0
  let end = Math.min(text.length, start + SNIPPET_WINDOW)
  if (end === text.length) start = Math.max(0, end - SNIPPET_WINDOW)

  // On a word boundary rather than in the middle of one.
  if (start > 0) {
    const boundary = text.lastIndexOf(' ', start + 20)
    if (boundary >= start && boundary <= start + 20 && (!first || boundary <= first.start)) start = boundary + 1
  }
  if (end < text.length) {
    const boundary = text.lastIndexOf(' ', end)
    if (boundary > start + SNIPPET_WINDOW / 2 && (!first || boundary >= first.end)) end = boundary
  }

  const lead = start > 0 ? ELLIPSIS : ''
  const tail = end < text.length ? ELLIPSIS : ''
  const piece = text.slice(start, end)
  const snippet = lead + piece.trim() + tail
  const shift = lead.length - (piece.length - piece.trimStart().length)
  return { snippet, spans: spansWithin(text, tokens, matched, start, end, shift - start) }
}

interface Variant {
  painted: Painted
  weight: number
}

interface WordScores {
  scores: Map<number, number>
  variants: Map<string, Painted>
}

export interface SearchOptions {
  /** The conversation the window stands over: its matches are counted apart. */
  conversation?: string
  /** Keep the list to that conversation. */
  onlyThatChat?: boolean
  limit?: number
  matchCase?: boolean
  wholeWords?: boolean
}

/**
 * An inverted index over the messages with BM25 scoring. Every query word must be found; a word may be
 * found by its beginning, by an edit or two, or by its truncated stem; a quoted phrase must stand as
 * written. Ported from TextIndex.kt.
 */
export class TextIndex {
  /** By term: the documents holding it, flattened as document, count, document, count... */
  private readonly postings = new Map<string, number[]>()
  /** Every term, sorted, so a prefix is a range found by binary search. */
  private readonly vocabulary: string[]
  private readonly lengths: number[]
  private readonly averageLength: number

  constructor(readonly messages: IndexedMessage[]) {
    this.lengths = new Array<number>(messages.length).fill(0)
    messages.forEach((message, document) => {
      const counts = new Map<string, number>()
      const tokens = wordsOf(message.text)
      for (const token of tokens) counts.set(token.term, (counts.get(token.term) ?? 0) + 1)
      this.lengths[document] = tokens.length
      for (const [term, count] of counts) {
        let list = this.postings.get(term)
        if (!list) this.postings.set(term, (list = []))
        list.push(document, count)
      }
    })
    this.vocabulary = [...this.postings.keys()].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))
    const sum = this.lengths.reduce((a, b) => a + b, 0)
    this.averageLength = messages.length === 0 ? 1 : Math.max(1, sum / messages.length)
  }

  search(query: string, options: SearchOptions = {}): Found {
    const { conversation, onlyThatChat = false, limit = 50, matchCase = false, wholeWords = false } = options
    const parsed = parseQuery(query)
    const seen = new Set<string>()
    const words = [...parsed.words, ...parsed.phrases.flatMap((phrase) => phrase.words)].filter((word) => {
      const key = matchCase ? `${word.term}\u0000${word.raw}` : word.term
      if (seen.has(key)) return false
      seen.add(key)
      return true
    })
    if (words.length === 0) return NOTHING

    const perWord = words.map((word) => this.scoresFor(word, matchCase, wholeWords))
    const narrowest = perWord.reduce((a, b) => (b.scores.size < a.scores.size ? b : a))
    const checked = matchCase || wholeWords

    const scored: [number, number][] = []
    for (const document of narrowest.scores.keys()) {
      let total = 0
      let everywhere = true
      for (const scores of perWord) {
        const score = scores.scores.get(document)
        if (score === undefined) {
          everywhere = false
          break
        }
        total += score
      }
      if (!everywhere) continue

      const text = this.messages[document].text
      if (parsed.phrases.length > 0) {
        const haystack = matchCase ? text : foldWord(text)
        if (!parsed.phrases.every((phrase) => haystack.includes(matchCase ? phrase.raw : phrase.folded))) continue
      }
      if (checked) {
        const tokens = wordsOf(text)
        const stands = perWord.every((scores) =>
          tokens.some((token) => {
            const painted = scores.variants.get(token.term)
            return painted !== undefined && paintOf(token, painted, text) !== undefined
          }),
        )
        if (!stands) continue
      }
      scored.push([document, total])
    }

    const conversationOf = (document: number): string => this.messages[document].conversation
    const inChat = conversation === undefined ? 0 : scored.filter(([document]) => conversationOf(document) === conversation).length
    const shownScored = onlyThatChat ? scored.filter(([document]) => conversation !== undefined && conversationOf(document) === conversation) : scored

    const ordered = [...shownScored]
      .sort((a, b) => b[1] - a[1] || this.messages[b[0]].at - this.messages[a[0]].at)
      .slice(0, limit)

    // One way of painting per term, the widest.
    const matched = new Map<string, Painted>()
    for (const scores of perWord) {
      for (const painted of scores.variants.values()) {
        const known = matched.get(painted.term)
        if (!known || painted.paint > known.paint) matched.set(painted.term, painted)
      }
    }

    const hits = ordered.map(([document, score]) => {
      const message = this.messages[document]
      const { snippet, spans } = snippetAround(message.text, matched)
      return { message, score, snippet, spans }
    })

    // Only the words that stand in what is shown are worth painting.
    const shown = new Set<string>()
    for (const hit of hits) for (const token of wordsOf(hit.message.text)) if (matched.has(token.term)) shown.add(token.term)

    return {
      hits,
      terms: [...shown].sort().map((term) => matched.get(term)!),
      total: scored.length,
      chatTotal: inChat,
      conversations: new Set(scored.map(([document]) => conversationOf(document))).size,
    }
  }

  /** The best score of every document for one query word, over all the ways the word may be found. */
  private scoresFor(word: QueryWord, matchCase: boolean, wholeWords: boolean): WordScores {
    const scores = new Map<number, number>()
    const found = new Map<string, Painted>()
    for (const variant of this.variantsOf(word, matchCase, wholeWords)) {
      const term = variant.painted.term
      const list = this.postings.get(term)
      if (!list || list.length === 0) continue
      const documents = list.length / 2
      const idf = Math.log(1 + (this.messages.length - documents + 0.5) / (documents + 0.5))
      for (let index = 0; index < list.length; index += 2) {
        const document = list[index]
        const count = list[index + 1]
        const saturated = (count * (K1 + 1)) / (count + K1 * (1 - B + (B * this.lengths[document]) / this.averageLength))
        const score = idf * saturated * variant.weight
        const known = scores.get(document)
        if (known === undefined || score > known) scores.set(document, score)
      }
      found.set(term, variant.painted)
    }
    return { scores, variants: found }
  }

  /** The terms one query word may stand for: itself, the terms it begins, typos, then its stem. */
  private variantsOf(word: QueryWord, matchCase: boolean, wholeWords: boolean): Variant[] {
    const variants = new Map<string, Variant>()
    const typed = word.term
    const painted = (term: string, paint: number): Painted => ({
      term,
      paint,
      ...(matchCase ? { text: word.raw.slice(0, paint) } : {}),
      ...(wholeWords ? { whole: true } : {}),
    })

    if (this.postings.has(typed)) variants.set(typed, { painted: painted(typed, typed.length), weight: EXACT })
    if (wholeWords) return [...variants.values()]

    const byPrefix = (prefix: string, paint: number, weight: number): void => {
      let count = 0
      for (let index = this.lowerBound(prefix); index < this.vocabulary.length && count < PREFIX_LIMIT; index++) {
        const term = this.vocabulary[index]
        if (!term.startsWith(prefix)) break
        if (variants.has(term)) continue
        variants.set(term, { painted: painted(term, paint), weight })
        count += 1
      }
    }

    if (typed.length >= PREFIX_MIN) byPrefix(typed, typed.length, PREFIX)

    const distance = matchCase ? 0 : typed.length >= FUZZY_TWO_MIN ? 2 : typed.length >= FUZZY_MIN ? 1 : 0
    if (distance > 0) {
      for (const term of this.vocabulary) {
        if (variants.has(term)) continue
        const gap = term.length - typed.length
        if (gap > distance || gap < -distance) continue
        if (withinEdits(typed, term, distance)) variants.set(term, { painted: painted(term, term.length), weight: FUZZY })
      }
    }

    if (typed.length >= STEM_MIN) {
      const stem = typed.slice(0, Math.max(STEM_KEEP, typed.length - STEM_CUT))
      byPrefix(stem, stem.length, STEM)
    }

    return [...variants.values()]
  }

  private lowerBound(word: string): number {
    let low = 0
    let high = this.vocabulary.length
    while (low < high) {
      const middle = (low + high) >>> 1
      if (this.vocabulary[middle] < word) low = middle + 1
      else high = middle
    }
    return low
  }
}
