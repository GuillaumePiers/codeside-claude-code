/**
 * The messages waiting for the turn in progress to end, by tab. Ported from SessionQueue.kt and
 * QueueRows.kt.
 *
 * Kept by the extension rather than by the page: the page is rebuilt when the panel is moved or
 * reloaded, and a message it was holding would go with it. Every change sends the whole list to the
 * page (`queue`); the first message fires when the turn ends.
 */
export interface QueueEntry {
  id: string
  text: string
  images: { mediaType: string; data: string }[]
  /** The pieces it was typed in, as the page sent them: opaque here, drawn by the page. */
  tokens?: unknown
  quotes?: string[]
  /** What the editor showed when Queue was pressed, as the agent reads it (see EditorContext.reminder). */
  context?: string
  /** The same, as the line under the message's card (see EditorContext.descriptor). */
  editor?: Record<string, unknown>
}

/** What a row draws of its words: two lines of a wide panel hold less than this. */
const ROW_CHARS = 400
/** A chip's own text (a quote, a folded paste): its caption is made of the first words. */
const CHIP_TEXT_CHARS = 200
const GLIMPSE_CHARS = 2
const CUT = '…'

type Json = Record<string, unknown>

const glimpse = (value: string): string => {
  const words = value.trim()
  const before = /^\s/.test(value) ? ' ' : ''
  if (!words) return before
  const after = /\s$/.test(value) ? ' ' : ''
  return `${before}${words.slice(0, GLIMPSE_CHARS).trimEnd()}${CUT}${after}`
}

const cutText = (value: unknown): unknown =>
  typeof value === 'string' && value.length > CHIP_TEXT_CHARS ? value.slice(0, CHIP_TEXT_CHARS) : value

/**
 * A queued message's pieces cut down for its row: no picture's bytes (the row asks for them when the
 * pointer is on one), the words cut to what a row shows - nothing reordered and no piece left out, so
 * an image keeps its number and two chips keep words between them.
 */
export const rowTokens = (tokens: unknown): unknown[] | undefined => {
  if (!Array.isArray(tokens)) return undefined
  let left = ROW_CHARS
  return tokens.map((token: unknown) => {
    if (!token || typeof token !== 'object') return token
    const piece = token as Json
    if (piece.chip && typeof piece.chip === 'object') {
      const chip = Object.fromEntries(
        Object.entries(piece.chip as Json)
          .filter(([key]) => key !== 'data')
          .map(([key, value]) => [key, key === 'text' ? cutText(value) : value]),
      )
      return { ...piece, chip }
    }
    if (typeof piece.value !== 'string') return piece
    const value = piece.value
    const kept = value.length <= left ? value : left > 0 ? `${value.slice(0, left).trimEnd()}${CUT}` : glimpse(value)
    left = Math.max(0, left - value.length)
    return { ...piece, value: kept }
  })
}

export class SessionQueue {
  private readonly bySession = new Map<string, QueueEntry[]>()

  of(sessionId: string): QueueEntry[] {
    return [...(this.bySession.get(sessionId) ?? [])]
  }

  /**
   * `before` is where a message taken out for editing goes back to: the one that stood after it. Gone by
   * now, the message goes to the end. The same id twice is the same message sent again, not a second one.
   */
  add(sessionId: string, entry: QueueEntry, before?: string): QueueEntry[] {
    let list = this.bySession.get(sessionId)
    if (!list) {
      list = []
      this.bySession.set(sessionId, list)
    }
    if (list.some((e) => e.id === entry.id)) return this.of(sessionId)
    const at = before ? list.findIndex((e) => e.id === before) : -1
    if (at >= 0) list.splice(at, 0, entry)
    else list.push(entry)
    return this.of(sessionId)
  }

  remove(sessionId: string, id: string): QueueEntry[] {
    const list = this.bySession.get(sessionId)
    if (list) this.bySession.set(sessionId, list.filter((e) => e.id !== id))
    return this.of(sessionId)
  }

  /** Out for editing, with the message that stood after it; undefined when it has already fired. */
  takeOut(sessionId: string, id: string): { entry: QueueEntry; before?: string } | undefined {
    const list = this.bySession.get(sessionId) ?? []
    const at = list.findIndex((e) => e.id === id)
    if (at < 0) return undefined
    const [entry] = list.splice(at, 1)
    return { entry, before: list[at]?.id }
  }

  /** In the order named; what the order does not mention keeps its place at the end. */
  reorder(sessionId: string, ids: string[]): QueueEntry[] {
    const list = this.bySession.get(sessionId) ?? []
    const named = ids.map((id) => list.find((e) => e.id === id)).filter((e): e is QueueEntry => e !== undefined)
    const rest = list.filter((e) => !named.includes(e))
    this.bySession.set(sessionId, [...named, ...rest])
    return this.of(sessionId)
  }

  /** The message at the front, taken out. */
  take(sessionId: string): QueueEntry | undefined {
    return this.bySession.get(sessionId)?.shift()
  }

  clear(sessionId: string): boolean {
    const had = (this.bySession.get(sessionId)?.length ?? 0) > 0
    this.bySession.delete(sessionId)
    return had
  }

  /** The `queue` message the page draws the list from. */
  message(sessionId: string): Json {
    return {
      type: 'queue',
      sessionId,
      items: this.of(sessionId).map((entry) => {
        const tokens = rowTokens(entry.tokens)
        const quotes = entry.quotes?.map((quote) => cutText(quote) as string)
        return {
          id: entry.id,
          text: entry.text,
          images: entry.images.length,
          ...(tokens ? { tokens } : {}),
          ...(quotes?.length ? { quotes } : {}),
        }
      }),
    }
  }
}
