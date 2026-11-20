/**
 * The tabs that can be opened again, the latest first. Ported from ClosedTabs.kt.
 *
 * A conversation's tab is kept with what it needs to come back (its conversation, its fork origin, its
 * draft, what was queued in it); one of the panel's own tabs (the statistics...) only by its id, name and
 * place, since only the page can open it. One row per conversation: closing it twice keeps the latest.
 */
export interface ClosedChat {
  kind: 'chat'
  key: string
  title: string
  closedAt: number
  /** The tab as it was kept between restarts (see SessionHub's TabState). */
  tab: { id: string; conversationId?: string; depth?: number }
  draft?: unknown
  queue?: unknown[]
}

export interface ClosedPanel {
  kind: 'panel'
  key: string
  title: string
  closedAt: number
  id: string
  place?: unknown
}

export type ClosedEntry = ClosedChat | ClosedPanel

export const CLOSED_LIMIT = 20

export const chatKey = (tab: { id: string; conversationId?: string }): string => `chat:${tab.conversationId ?? tab.id}`
export const panelKey = (id: string): string => `panel:${id}`

export class ClosedTabs {
  private entries: ClosedEntry[] = []

  constructor(private readonly limit = CLOSED_LIMIT) {}

  push(entry: ClosedEntry): void {
    this.entries = [entry, ...this.entries.filter((e) => e.key !== entry.key)].slice(0, this.limit)
  }

  /**
   * The row named by `key`, or the latest one that is not open already (`open`): a tab reopened from the
   * menu since is skipped rather than opened twice.
   */
  take(key: string | undefined, open: (entry: ClosedEntry) => boolean): ClosedEntry | undefined {
    if (key !== undefined) {
      const entry = this.entries.find((e) => e.key === key)
      if (!entry) return undefined
      this.entries = this.entries.filter((e) => e !== entry)
      return open(entry) ? undefined : entry
    }
    while (this.entries.length > 0) {
      const entry = this.entries.shift()!
      if (!open(entry)) return entry
    }
    return undefined
  }

  /** A conversation moved to the trash is nothing to reopen. */
  forget(conversationId: string): boolean {
    const before = this.entries.length
    this.entries = this.entries.filter((e) => !(e.kind === 'chat' && e.tab.conversationId === conversationId))
    return this.entries.length !== before
  }

  list(): ClosedEntry[] {
    return [...this.entries]
  }

  /** The conversations' rows, kept between restarts; the panel's own tabs are not worth keeping. */
  chats(): ClosedChat[] {
    return this.entries.filter((e): e is ClosedChat => e.kind === 'chat')
  }

  load(chats: ClosedChat[]): void {
    this.entries = [...this.entries.filter((e) => e.kind !== 'chat'), ...chats]
      .sort((a, b) => b.closedAt - a.closedAt)
      .slice(0, this.limit)
  }

  /** The `closedTabs` message the menu draws. */
  message(): Record<string, unknown> {
    return {
      type: 'closedTabs',
      tabs: this.entries.map((entry) =>
        entry.kind === 'chat'
          ? {
              key: entry.key,
              title: entry.title,
              closedAt: entry.closedAt,
              kind: (entry.tab.depth ?? 0) > 0 ? 'fork' : 'chat',
              ...(entry.tab.conversationId ? { conversationId: entry.tab.conversationId } : {}),
            }
          : { key: entry.key, title: entry.title, closedAt: entry.closedAt, kind: 'panel', id: entry.id },
      ),
    }
  }
}
