import * as path from 'node:path'
import { shellWord } from '../../../webview/src/shellWords'
import { slugFor } from '../History'
import { AiRuns } from './AiRuns'
import { aiSearch } from './AiSearch'
import { SearchIndex, transcriptsOf } from './SearchIndex'
import { snippetAround, type Hit } from './TextIndex'

type Message = Record<string, unknown> & { type?: string }

/** How many hits a list is worth, and how much of a message travels with its hit. */
const SEARCH_LIMIT = 50
const SEARCH_TEXT_LIMIT = 3_000
/** Late enough not to compete with the opening of the project, early enough to be done before anybody searches. */
const SEARCH_WARM_UP_MS = 20_000
const ERROR_LIMIT = 160

const str = (value: unknown): string => (typeof value === 'string' ? value : '')

/** The CLI can be verbose when it is unhappy; the strip above the results has room for one line. */
const shortError = (message: string): string => {
  const line = message.split('\n').map((l) => l.trim()).find((l) => l) ?? shellWord('searchFailedPlain')
  return line.length > ERROR_LIMIT ? `${line.slice(0, ERROR_LIMIT)}…` : line
}

/** How the AI search starts the CLI: `env` is the current account's, undefined when it cannot be reached. */
export interface SearchLaunch {
  executable: string
  settingSources?: string
  env?: Record<string, string>
}

export interface SearchDeskOptions {
  cwd: string
  /** Where the index keeps its copy on disk; absent, it lives in memory only. */
  searchDir?: string
  warmUpMs?: number
  post: (message: unknown) => void
  log: (line: string) => void
  /** Conversations left out of the search (a scenario run's). */
  hidden: () => Set<string>
  /** The conversation a tab holds, for a search in that chat. */
  conversationOf: (sessionId: string) => string | undefined
  launch: () => SearchLaunch
}

/** The page's `search`, `searchAi` and `searchCancel` messages: the project's conversations, searched. */
export class SearchDesk {
  private index?: SearchIndex
  private readonly runs = new AiRuns<() => void>((stop) => stop())
  private readonly warmUp: NodeJS.Timeout

  constructor(private readonly options: SearchDeskOptions) {
    // The first build reads every transcript of the project: paid in the background, not at the first keystroke.
    this.warmUp = setTimeout(() => {
      this.searchIndex()
        .refresh({ force: true })
        .catch((error: unknown) => options.log(`search: warm-up failed: ${String(error)}`))
    }, options.warmUpMs ?? SEARCH_WARM_UP_MS)
    this.warmUp.unref()
  }

  handle(message: Message): boolean {
    switch (message.type) {
      case 'search':
        void this.find(message)
        return true
      case 'searchAi':
        void this.ask(message)
        return true
      case 'searchCancel':
        this.runs.cancel(str(message.id))
        return true
      default:
        return false
    }
  }

  dispose(): void {
    clearTimeout(this.warmUp)
    this.runs.stopAll()
  }

  private searchIndex(): SearchIndex {
    const { cwd, searchDir, hidden, log } = this.options
    this.index ??= new SearchIndex(
      searchDir ? path.join(searchDir, slugFor(cwd)) : undefined,
      () => {
        const left = hidden()
        return transcriptsOf(cwd).filter((file) => !left.has(path.basename(file, '.jsonl')))
      },
      log,
    )
    return this.index
  }

  /** A typed search, in the tab's conversation or the whole project; both scopes are counted either way. */
  private async find(message: Message): Promise<void> {
    const id = str(message.id)
    if (!id) return
    const onlyThatChat = str(message.scope) === 'chat'
    const conversation = this.options.conversationOf(str(message.sessionId))
    const index = this.searchIndex()
    try {
      await index.refresh()
      const found = index.search(str(message.query), {
        conversation,
        onlyThatChat,
        limit: SEARCH_LIMIT,
        matchCase: message.matchCase === true,
        wholeWords: message.wholeWords === true,
      })
      this.options.post({
        type: 'searchResults',
        id,
        hits: found.hits.map((hit) => this.hitMessage(index, hit)),
        terms: found.terms,
        counts: { chat: found.chatTotal, project: found.total, conversations: found.conversations },
        total: onlyThatChat ? found.chatTotal : found.total,
      })
    } catch (error) {
      this.options.log(`search failed: ${String(error)}`)
      this.options.post({ type: 'searchResults', id, hits: [], terms: [], error: shellWord('searchFailed', error instanceof Error ? error.message : String(error)) })
    }
  }

  /** A described search: a model reads the conversations as text and names the messages it means. */
  private async ask(message: Message): Promise<void> {
    const id = str(message.id)
    if (!id) return
    const runs = this.runs
    runs.asked(id)
    const failed = (error: string): void =>
      this.options.post({ type: 'searchResults', id, hits: [], terms: [], error: shortError(error) })
    const index = this.searchIndex()
    let corpus: string
    try {
      await index.refresh({ force: true })
      corpus = index.corpus()
    } catch (error) {
      this.options.log(`search: the corpus could not be written: ${String(error)}`)
      if (!runs.finished(id)) failed(shellWord('searchCorpusFailed'))
      return
    }
    // Taken back while the corpus was being written: never started, never paid for.
    if (runs.isCancelled(id)) {
      runs.finished(id)
      return
    }
    const { executable, settingSources, env } = this.options.launch()
    if (!env) {
      if (!runs.finished(id)) failed(shellWord('accountUnreachable'))
      return
    }
    await aiSearch({
      executable,
      corpus,
      query: str(message.query),
      settingSources,
      env,
      onStarted: (stop) => runs.started(id, stop),
      onStep: (step) => {
        if (runs.isCancelled(id)) return
        // A conversation is named by its title: its id tells nobody anything.
        const subject = step.kind === 'read' ? index.titleOf(step.subject) : step.subject
        this.options.post({ type: 'searchProgress', id, kind: step.kind, subject })
      },
      onError: (error) => {
        if (!runs.finished(id)) failed(error)
      },
      onResult: (picked) => {
        if (runs.finished(id)) return
        // The model names a message, the index says what it is: one it cannot find was invented.
        const hits = picked.flatMap((hit) => {
          const found = index.lookup(hit.conversation, hit.uuid)
          if (!found) return []
          const { snippet, spans } = snippetAround(found.text, new Map())
          return [this.hitMessage(index, { message: found, score: 0, snippet, spans }, hit.reason)]
        })
        this.options.post({ type: 'searchResults', id, hits, terms: [], total: hits.length })
      },
    })
  }

  private hitMessage(index: SearchIndex, hit: Hit, reason?: string): Message {
    const { message } = hit
    const titleSource = index.titleSourceOf(message.conversation)
    return {
      conversationId: message.conversation,
      uuid: message.uuid,
      speaker: message.speaker,
      at: message.at,
      title: index.titleOf(message.conversation),
      named: titleSource !== 'heuristic',
      titleSource,
      messages: index.messagesIn(message.conversation),
      snippet: hit.snippet,
      spans: hit.spans,
      text: message.text.slice(0, SEARCH_TEXT_LIMIT),
      truncated: message.text.length > SEARCH_TEXT_LIMIT,
      length: message.text.length,
      ...(reason ? { reason } : {}),
    }
  }
}
