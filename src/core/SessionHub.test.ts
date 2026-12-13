import { execFileSync } from 'node:child_process'
import * as fs from 'node:fs'
import * as path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { fakeClaude, tempDir, waitFor, writeJsonl } from './__fixtures__/fakeClaude'
import { runCli } from './CliHelp'
import { slugFor } from './History'
import { RunStore } from './scenarios/RunStore'
import type { Scenario } from '../../webview/src/protocol'
import { projectKey } from './scenarios/RunStore'
import { type HubOptions, type SavedTabs, SessionHub } from './SessionHub'
import type { StatusSummary } from './StatusSummary'
import type { SettingsData } from './Settings'

type Message = Record<string, unknown>
const str = (value: unknown): string => (typeof value === 'string' ? value : '')

describe('SessionHub', () => {
  let home: string
  let project: string
  let posted: Message[]
  let logged: string[]
  let hub: SessionHub | undefined
  const saved = process.env.CLAUDE_CONFIG_DIR

  beforeEach(() => {
    home = tempDir()
    project = fs.realpathSync(tempDir())
    process.env.CLAUDE_CONFIG_DIR = home
    posted = []
    logged = []
  })

  afterEach(() => {
    hub?.dispose()
    hub = undefined
    if (saved === undefined) delete process.env.CLAUDE_CONFIG_DIR
    else process.env.CLAUDE_CONFIG_DIR = saved
    fs.rmSync(home, { recursive: true, force: true })
    fs.rmSync(project, { recursive: true, force: true })
  })

  const make = (extra: Partial<HubOptions> = {}): SessionHub => {
    // A disposed hub may still answer late (git, usage): only the current one is heard.
    const created: SessionHub = new SessionHub({
      cwd: project,
      executable: fakeClaude(),
      version: '9.9.9',
      accountsDir: path.join(home, 'codeside'),
      // The page receives batches as arrays; tests read them flat.
      post: (message) => {
        if (hub === created) posted.push(...(Array.isArray(message) ? (message as Message[]) : [message as Message]))
      },
      log: (line) => {
        if (hub === created) logged.push(line)
      },
      ...extra,
    })
    hub = created
    return created
  }

  const find = (type: string, where: (m: Message) => boolean = () => true): Message | undefined =>
    posted.find((m) => m.type === type && where(m))
  const all = (type: string): Message[] => posted.filter((m) => m.type === type)

  it('answers ready with the initial state', async () => {
    make().handle({ type: 'ready' })
    await waitFor(() => find('project'))
    expect(find('init')).toMatchObject({ type: 'init', projectName: path.basename(project), workingDirectory: project, pluginVersion: '9.9.9' })
    expect(find('auth')).toEqual({ type: 'auth', installed: true, loggedIn: true, email: 'someone@example.com', executablePath: expect.any(String) as string })
    expect(find('theme')).toEqual({ type: 'theme', theme: '', ideDark: true })
    expect(find('locale')).toEqual({ type: 'locale', language: '', ideLanguage: 'en' })
    expect(find('sessions')).toEqual({ type: 'sessions', sessions: [] })
    expect(find('commandHints')).toEqual({ type: 'commandHints', hints: {} })
  })

  it('answers that the usage report is declined, whatever the page asks', async () => {
    make().handle({ type: 'ready' })
    await waitFor(() => find('init'))
    expect(find('usageStats')).toEqual({ type: 'usageStats', consent: 'declined', lastSent: 0 })

    posted = []
    hub!.handle({ type: 'setUsageStats', granted: true })
    hub!.handle({ type: 'usageStatsPreview' })
    expect(find('usageStats')).toEqual({ type: 'usageStats', consent: 'declined', lastSent: 0 })
    expect(find('usageStatsReport')).toEqual({ type: 'usageStatsReport', text: '' })
  })

  it('builds the debug report of a tab: versions and the process, none of what was said', async () => {
    make({ ideName: 'Visual Studio Code', ideVersion: '1.99.0' })
    hub!.handle({ type: 'prompt', sessionId: 't1', id: 'p1', text: 'a secret sentence' })
    await waitFor(() => find('agent', (m) => (m.event as Message).type === 'result'))
    hub!.handle({ type: 'feedbackOpen' })
    hub!.handle({ type: 'feedbackReport', sessionId: 't1' })

    const text = String((await waitFor(() => find('feedbackLog')))?.text)
    expect(text).toContain('Codeside: 9.9.9')
    expect(text).toContain('Editor: Visual Studio Code 1.99.0')
    expect(text).toContain('Claude Code CLI: 9.8.7 (Claude Code)')
    expect(text).toContain('Tab: t1')
    expect(text).toContain('Conversation: fake-session-1')
    expect(text).toMatch(/Z started$/m)
    expect(text).not.toContain('a secret sentence')
    expect(text).not.toContain('echo:')
  })

  it('searches the project, and the conversation of the tab, counting both', async () => {
    const folder = path.join(home, 'projects', slugFor(project))
    const said = (uuid: string, text: string, type = 'user') => ({ type, uuid, timestamp: '2026-11-20T10:00:00.000Z', message: { role: type, content: [{ type: 'text', text }] } })
    make({ searchDir: path.join(home, 'search') })
    hub!.handle({ type: 'prompt', sessionId: 't1', id: 'p1', text: 'hello' })
    await waitFor(() => find('agent', (m) => (m.event as Message).type === 'result'))
    writeJsonl(path.join(folder, 'fake-session-1.jsonl'), [said('u1', 'the deepgram balance is hidden'), said('a1', 'An Owner key shows it', 'assistant')])
    writeJsonl(path.join(folder, 'other.jsonl'), [said('u2', 'deepgram again'), { type: 'ai-title', aiTitle: 'Other talk' }])

    hub!.handle({ type: 'search', id: 's1', sessionId: 't1', scope: 'project', query: 'deepgr' })
    const everywhere = await waitFor(() => find('searchResults', (m) => m.id === 's1'))
    expect(everywhere).toMatchObject({ counts: { chat: 1, project: 2, conversations: 2 }, total: 2, terms: [{ term: 'deepgram', paint: 6 }] })
    const other = (everywhere.hits as Message[]).find((hit) => hit.conversationId === 'other')
    expect(other).toMatchObject({ uuid: 'u2', speaker: 'you', title: 'Other talk', titleSource: 'llm', named: true, messages: 1, snippet: 'deepgram again', spans: [[0, 6]], text: 'deepgram again', truncated: false, length: 14 })

    hub!.handle({ type: 'search', id: 's2', sessionId: 't1', scope: 'chat', query: 'deepgram' })
    const inChat = await waitFor(() => find('searchResults', (m) => m.id === 's2'))
    expect((inChat.hits as Message[]).map((hit) => hit.uuid)).toEqual(['u1'])
    expect(inChat.total).toBe(1)
    expect(fs.existsSync(path.join(home, 'search', slugFor(project), 'manifest.json'))).toBe(true)
  })

  it('asks a model to search the conversations: steps, its hits, and none it invented', async () => {
    const folder = path.join(home, 'projects', slugFor(project))
    writeJsonl(path.join(folder, 'conv-1.jsonl'), [
      { type: 'user', uuid: 'u1', timestamp: '2026-11-20T10:00:00.000Z', message: { content: 'the frames for the marketplace page' } },
      { type: 'ai-title', aiTitle: 'Marketplace frames' },
    ])
    make({ searchDir: path.join(home, 'search') })
    hub!.handle({ type: 'searchAi', id: 'ai1', sessionId: 't1', query: 'marketplace' })

    const answer = await waitFor(() => find('searchResults', (m) => m.id === 'ai1'))
    expect(answer.error).toBeUndefined()
    expect(answer.hits).toEqual([expect.objectContaining({ conversationId: 'conv-1', uuid: 'u1', title: 'Marketplace frames', reason: 'it says so' })])
    expect(all('searchProgress').map((m) => [m.kind, m.subject])).toEqual([
      ['list', ''],
      ['grep', 'marketplace'],
      ['read', 'Marketplace frames'],
    ])
  })

  it('says why a model search failed, and drops a cancelled one', async () => {
    make({ searchDir: path.join(home, 'search') })
    hub!.handle({ type: 'searchAi', id: 'ai2', sessionId: 't1', query: 'refuse' })
    expect(await waitFor(() => find('searchResults', (m) => m.id === 'ai2'))).toMatchObject({ hits: [], error: 'Not logged in' })

    hub!.handle({ type: 'searchAi', id: 'ai3', sessionId: 't1', query: 'hang' })
    await waitFor(() => find('searchProgress', (m) => m.id === 'ai3' && m.kind === 'grep'))
    hub!.handle({ type: 'searchCancel', id: 'ai3' })
    await new Promise((resolve) => setTimeout(resolve, 300))
    expect(find('searchResults', (m) => m.id === 'ai3')).toBeUndefined()

    // Taken back before the corpus was even written: nothing starts.
    hub!.handle({ type: 'searchAi', id: 'ai4', sessionId: 't1', query: 'marketplace' })
    hub!.handle({ type: 'searchCancel', id: 'ai4' })
    await new Promise((resolve) => setTimeout(resolve, 300))
    expect(find('searchProgress', (m) => m.id === 'ai4')).toBeUndefined()
    expect(find('searchResults', (m) => m.id === 'ai4')).toBeUndefined()
  })

  it("handles a mod's lines: drops the redraws, keeps its states, adds its commands, draws its question", async () => {
    make()
    hub!.handle({ type: 'prompt', sessionId: 't1', id: 'p1', text: 'mods' })
    await waitFor(() => find('agent', (m) => (m.event as Message).subtype === 'acc_mod_question'))
    const subtypes = all('agent').map((m) => (m.event as Message).subtype)
    expect(subtypes).not.toContain('ui_invalidate')
    expect(subtypes).not.toContain('commands_changed')
    expect(subtypes).toEqual(expect.arrayContaining(['ui_status', 'ui_panes', 'ui_toast', 'ui_log']))
    expect(find('addedCommands')).toEqual({ type: 'addedCommands', hints: { replay: { description: 'Replay the last turn', argumentHint: '<turn>' } } })
    expect(find('agent', (m) => (m.event as Message).subtype === 'acc_mod_question')?.event).toMatchObject({
      tool_use_id: 'toolu_plugin_1',
      input: { questions: [expect.objectContaining({ question: 'Pick one' })] },
    })

    // A page that reloads is handed what the mods have standing and the question still waiting - not the toast, not the log.
    posted = []
    hub!.handle({ type: 'ready' })
    await waitFor(() => find('init'))
    expect(all('agent').filter((m) => !m.replay).map((m) => (m.event as Message).subtype)).toEqual(['acc_mod_question', 'ui_status', 'ui_panes'])
    expect(find('addedCommands')).toBeDefined()

    // The question is answered the way any question is.
    hub!.handle({ type: 'askAnswer', sessionId: 't1', id: 'toolu_plugin_1', answers: { 'Pick one': 'Red' } })
    expect(find('askResolved')).toEqual({ type: 'askResolved', sessionId: 't1', id: 'toolu_plugin_1', outcome: 'answered' })
    await waitFor(() => find('agent', (m) => ((m.event as { message?: { content?: { text?: string }[] } }).message?.content?.[0]?.text ?? '').startsWith('mod answered')))

    // The tab closed: its mods' commands leave the hint.
    posted = []
    hub!.handle({ type: 'closeSession', sessionId: 't1' })
    expect(find('addedCommands')).toEqual({ type: 'addedCommands', hints: {} })
  })

  it('clears what the mods had standing when their process ends', async () => {
    make()
    hub!.handle({ type: 'prompt', sessionId: 't1', id: 'p1', text: 'mods' })
    await waitFor(() => find('agent', (m) => (m.event as Message).subtype === 'acc_mod_question'))
    posted = []
    hub!.handle({ type: 'kill', sessionId: 't1' })
    await waitFor(() => find('agent', (m) => (m.event as Message).subtype === 'ui_panes'))
    expect(all('agent').map((m) => m.event)).toEqual(
      expect.arrayContaining([
        { type: 'system', subtype: 'ui_status', plugin: 'probe', text: null },
        { type: 'system', subtype: 'ui_panes', panes: [] },
      ]),
    )
  })

  it('tells the page which side the panel stands on', async () => {
    let side: 'left' | 'right' | 'bottom' = 'left'
    make({ editor: { isDark: () => true, language: () => 'en', monoFamily: () => '', snapshot: () => undefined, dockSide: () => side } as unknown as HubOptions['editor'] })
    hub!.handle({ type: 'ready' })
    expect(await waitFor(() => find('dockAnchor'))).toEqual({ type: 'dockAnchor', anchor: 'left' })
    side = 'right'
    hub!.dockChanged()
    expect(all('dockAnchor').at(-1)).toEqual({ type: 'dockAnchor', anchor: 'right' })
  })

  describe('Claude accounts', () => {
    const savedHome = process.env.FAKE_CLAUDE_HOME
    afterEach(() => {
      if (savedHome === undefined) delete process.env.FAKE_CLAUDE_HOME
      else process.env.FAKE_CLAUDE_HOME = savedHome
    })

    /** A terminal that runs what it is given at once, as the person would type their way through the sign-in. */
    const withTerminal = (): HubOptions['editor'] =>
      ({
        isDark: () => true,
        language: () => 'en',
        monoFamily: () => '',
        snapshot: () => undefined,
        saveAll: () => Promise.resolve(),
        isAway: () => false,
        runInTerminal: async (_name: string, command: string, args: string[], env?: Record<string, string>) => {
          await runCli(command, args, project, '', 10_000, env)
        },
      }) as unknown as HubOptions['editor']

    const accountsOf = (): Message | undefined => posted.filter((m) => m.type === 'accounts').at(-1)

    it('adds an account in a terminal, and new conversations run on it', async () => {
      process.env.FAKE_CLAUDE_HOME = home
      make({ editor: withTerminal(), accountPollMs: 20 })
      hub!.handle({ type: 'accountList' })
      await waitFor(() => (accountsOf()?.capability ? true : undefined))
      expect(accountsOf()).toMatchObject({ capability: 'supported', current: '', accounts: [{ id: '', isDefault: true, email: 'someone@example.com', health: 'present' }] })

      hub!.handle({ type: 'accountAdd' })
      await waitFor(() => (accountsOf()?.current ? true : undefined))
      const listed = accountsOf()!
      const added = (listed.accounts as Message[])[1]
      expect(added).toMatchObject({ email: 'second@example.com', plan: 'max' })
      expect(added.pending).toBeUndefined()
      expect(listed.current).toBe(added.id)
      expect(fs.readdirSync(path.join(home, 'codeside', 'accounts'))).toHaveLength(1)

      hub!.handle({ type: 'prompt', sessionId: 't1', id: 'p1', text: 'hello' })
      const init = await waitFor(() => find('agent', (m) => (m.event as Message).subtype === 'init'))
      expect((init.event as Message).fake_account).toBe('second@example.com')
      expect(find('account')).toEqual({ type: 'account', sessionId: 't1', accountId: added.id })

      // Back to the CLI's own sign-in: the next new conversation runs on it.
      hub!.handle({ type: 'accountUse', id: '' })
      hub!.handle({ type: 'prompt', sessionId: 't2', id: 'p2', text: 'hello' })
      const second = await waitFor(() => find('agent', (m) => m.sessionId === 't2' && (m.event as Message).subtype === 'init'))
      expect((second.event as Message).fake_account).toBe('someone@example.com')

      hub!.handle({ type: 'accountRename', id: str(added.id), alias: 'Work' })
      expect((accountsOf()!.accounts as Message[])[1]).toMatchObject({ alias: 'Work' })
      hub!.handle({ type: 'accountForget', id: str(added.id) })
      expect((accountsOf()!.accounts as Message[]).map((a) => a.id)).toEqual([''])
      expect(fs.readdirSync(path.join(home, 'codeside', 'accounts'))).toEqual([])
    })

    /** Signs a second account in through the screen; it becomes the one in use, being the first added. */
    const addAccount = async (): Promise<string> => {
      hub!.handle({ type: 'accountAdd' })
      await waitFor(() => (accountsOf()?.current ? true : undefined))
      return str(accountsOf()!.current)
    }
    const initOf = (sessionId: string, after = 0): Message | undefined =>
      posted.slice(after).find((m) => m.type === 'agent' && m.sessionId === sessionId && (m.event as Message).subtype === 'init')

    it('moves a quiet tab onto the account chosen: its process goes, the next message resumes on the new one', async () => {
      process.env.FAKE_CLAUDE_HOME = home
      const argsFile = path.join(home, 'args.jsonl')
      process.env.FAKE_CLAUDE_ARGS = argsFile
      try {
        make({ editor: withTerminal(), accountPollMs: 20 })
        hub!.handle({ type: 'prompt', sessionId: 't1', id: 'p1', text: 'hello' })
        await waitFor(() => find('status', (m) => m.sessionId === 't1' && m.state === 'idle'))
        writeJsonl(path.join(home, 'projects', slugFor(project), 'fake-session-1.jsonl'), [{ type: 'user', uuid: 'u1', message: { content: 'hello' } }])

        const id = await addAccount()
        expect(await waitFor(() => find('processReplaced', (m) => m.sessionId === 't1'))).toEqual({ type: 'processReplaced', sessionId: 't1' })
        expect(find('turnStopped')).toBeUndefined()

        const before = posted.length
        hub!.handle({ type: 'prompt', sessionId: 't1', id: 'p2', text: 'again' })
        const init = await waitFor(() => initOf('t1', before))
        expect((init.event as Message).fake_account).toBe('second@example.com')
        expect(posted.slice(before).find((m) => m.type === 'account')).toEqual({ type: 'account', sessionId: 't1', accountId: id })
        const launches = fs.readFileSync(argsFile, 'utf8').trim().split('\n').map((line) => JSON.parse(line) as string[]).filter((args) => args[0] === '--print' && !args.includes('--safe-mode'))
        expect(launches.at(-1)).toEqual(expect.arrayContaining(['--resume', 'fake-session-1']))
      } finally {
        delete process.env.FAKE_CLAUDE_ARGS
      }
    })

    it('stops a turn under way to move it, and its queued message goes to the new process', async () => {
      process.env.FAKE_CLAUDE_HOME = home
      make({ editor: withTerminal(), accountPollMs: 20 })
      await addAccount()
      hub!.handle({ type: 'prompt', sessionId: 't1', id: 'p1', text: 'very slow turn' })
      await waitFor(() => initOf('t1'))
      hub!.handle({ type: 'queuePrompt', sessionId: 't1', id: 'q1', text: 'after the move' })

      const before = posted.length
      hub!.handle({ type: 'accountUse', id: '' })
      expect(find('turnStopped')).toEqual({ type: 'turnStopped', sessionId: 't1', reason: 'account' })
      await waitFor(() => posted.slice(before).find((m) => m.type === 'processReplaced'))
      const init = await waitFor(() => initOf('t1', before))
      expect((init.event as Message).fake_account).toBe('someone@example.com')
    })

    it('takes down a turn that will not stop, once its time is up', async () => {
      process.env.FAKE_CLAUDE_HOME = home
      make({ editor: withTerminal(), accountPollMs: 20, accountMoveDeadlineMs: 100 })
      await addAccount()
      hub!.handle({ type: 'prompt', sessionId: 't1', id: 'p1', text: 'very slow stubborn turn' })
      await waitFor(() => initOf('t1'))
      const before = posted.length
      hub!.handle({ type: 'accountUse', id: '' })
      await waitFor(() => posted.slice(before).find((m) => m.type === 'processReplaced'))
      expect(posted.slice(before).find((m) => m.type === 'status' && m.sessionId === 't1')).toMatchObject({ state: 'idle' })
    })

    it('leaves a tab already on the chosen account alone', async () => {
      process.env.FAKE_CLAUDE_HOME = home
      make({ editor: withTerminal(), accountPollMs: 20 })
      await addAccount()
      hub!.handle({ type: 'prompt', sessionId: 't1', id: 'p1', text: 'hello' })
      await waitFor(() => find('status', (m) => m.sessionId === 't1' && m.state === 'idle'))
      const before = posted.length
      hub!.handle({ type: 'accountUse', id: str(accountsOf()!.current) })
      expect(posted.slice(before).find((m) => m.type === 'processReplaced' || m.type === 'turnStopped')).toBeUndefined()
    })

    it("gives each account its own figures, and a turn asks for its account's", async () => {
      process.env.FAKE_CLAUDE_HOME = home
      make({ editor: withTerminal(), accountPollMs: 20, accountUsageGapMs: 50 })
      const id = await addAccount()
      hub!.handle({ type: 'accountList' })
      await waitFor(() => (all('usage').some((m) => m.account === id) && all('usage').some((m) => m.account === '') ? true : undefined), 10_000)
      expect(all('usage').find((m) => m.account === '')).toMatchObject({ session: { percent: 42 } })
      expect(all('usage').find((m) => m.account === id)).toMatchObject({ session: { percent: 77 }, week: { percent: 12 } })

      posted = []
      hub!.handle({ type: 'prompt', sessionId: 't1', id: 'p1', text: 'hello' })
      expect(await waitFor(() => find('usage', (m) => m.account === id), 10_000)).toMatchObject({ session: { percent: 77 } })
      expect(fs.existsSync(path.join(home, 'codeside', 'usage', id))).toBe(true)
    })

    const carryOnOf = (sessionId: string, after = 0): Message | undefined =>
      posted.slice(after).find((m) => m.type === 'promptEcho' && m.sessionId === sessionId && m.auto)

    it('carries on by itself a turn stopped to move it, before the queued message', async () => {
      process.env.FAKE_CLAUDE_HOME = home
      make({ editor: withTerminal(), accountPollMs: 20 })
      await addAccount()
      hub!.handle({ type: 'prompt', sessionId: 't1', id: 'p1', text: 'very slow turn' })
      await waitFor(() => initOf('t1'))
      hub!.handle({ type: 'queuePrompt', sessionId: 't1', id: 'q1', text: 'after the move' })
      hub!.handle({ type: 'accountUse', id: '' })

      const echo = await waitFor(() => carryOnOf('t1'))
      expect(echo).toMatchObject({ auto: 'accountSwitch' })
      expect(str(echo.text)).toMatch(/^<panel-carry-on reason="accountSwitch">The interruption above was an automatic switch/)
      // The queued message goes after the carry-on's turn, not with it.
      const queued = await waitFor(() => find('promptEcho', (m) => m.id === 'q1'))
      expect(posted.indexOf(queued)).toBeGreaterThan(posted.indexOf(echo))
    })

    it('waits out a limit, holds the queue meanwhile, and carries on at once on another account', async () => {
      process.env.FAKE_CLAUDE_HOME = home
      make({ editor: withTerminal(), accountPollMs: 20 })
      hub!.handle({ type: 'prompt', sessionId: 't1', id: 'p1', text: 'limit me' })
      const wait = await waitFor(() => find('carryOnWait', (m) => m.sessionId === 't1'))
      expect(Number(wait.until)).toBeGreaterThan(Date.now() + 3_500_000)
      expect(wait.guess).toBeUndefined()

      hub!.handle({ type: 'queuePrompt', sessionId: 't1', id: 'q1', text: 'later' })
      await new Promise((resolve) => setTimeout(resolve, 200))
      expect(find('promptEcho', (m) => m.id === 'q1')).toBeUndefined()

      // "Don't carry on": the screen loses the wait, the queue still waits for the reset.
      hub!.handle({ type: 'cancelCarryOn', sessionId: 't1' })
      expect(all('carryOnWait').at(-1)).toEqual({ type: 'carryOnWait', sessionId: 't1' })
      expect(find('promptEcho', (m) => m.id === 'q1')).toBeUndefined()

      // A new account: the work goes on there at once, in the limit's words.
      hub!.handle({ type: 'prompt', sessionId: 't2', id: 'p2', text: 'limit me' })
      await waitFor(() => find('carryOnWait', (m) => m.sessionId === 't2'))
      await addAccount()
      const echo = await waitFor(() => carryOnOf('t2'))
      expect(str(echo.text)).toContain('has since moved to another account')
    })

    it('carries on after a restart only when background agents were lost', async () => {
      process.env.FAKE_CLAUDE_HOME = home
      make({ editor: withTerminal(), accountPollMs: 20 })
      hub!.handle({ type: 'prompt', sessionId: 't1', id: 'p1', text: 'agents' })
      hub!.handle({ type: 'prompt', sessionId: 't2', id: 'p2', text: 'hello' })
      await waitFor(() => (all('status').filter((m) => m.state === 'idle').length >= 2 ? true : undefined))
      await addAccount()
      const echo = await waitFor(() => carryOnOf('t1'))
      expect(echo).toMatchObject({ auto: 'restart' })
      await new Promise((resolve) => setTimeout(resolve, 200))
      expect(carryOnOf('t2')).toBeUndefined()
    })

    it('forgets what was owed when somebody speaks', async () => {
      process.env.FAKE_CLAUDE_HOME = home
      make()
      hub!.handle({ type: 'prompt', sessionId: 't1', id: 'p1', text: 'limit me' })
      await waitFor(() => find('carryOnWait', (m) => m.sessionId === 't1' && m.until !== undefined))
      hub!.handle({ type: 'prompt', sessionId: 't1', id: 'p2', text: 'hello' })
      expect(all('carryOnWait').at(-1)).toEqual({ type: 'carryOnWait', sessionId: 't1' })
    })

    it('says why an account could not be added, and never runs a turn on a drawer that is gone', async () => {
      process.env.FAKE_CLAUDE_HOME = home
      make({ accountPollMs: 20 })
      hub!.handle({ type: 'accountAdd' })
      expect(await waitFor(() => find('accountOutcome'))).toEqual({ type: 'accountOutcome', code: 'no-terminal' })

      // A registry naming a drawer that is not there any more.
      const missing = path.join(home, 'codeside', 'accounts', 's-gone')
      fs.mkdirSync(path.join(home, 'codeside'), { recursive: true })
      fs.writeFileSync(
        path.join(home, 'codeside', 'accounts.json'),
        JSON.stringify({ version: 1, current: 'acc1', defaultEmail: '', defaultPlan: '', defaultAlias: '', accounts: [{ id: 'acc1', storeDir: missing, email: 'x@y.z', orgUuid: 'o', plan: 'pro', alias: '', addedAt: 1 }] }),
      )
      hub!.handle({ type: 'prompt', sessionId: 't1', id: 'p1', text: 'hello' })
      expect(await waitFor(() => find('error', (m) => m.sessionId === 't1'))).toMatchObject({ message: 'CODESIDE|newTabAccountUnreachable' })
      expect(find('agent')).toBeUndefined()
    })
  })

  it('keeps the scenarios on their shelves and answers the screen', () => {
    make()
    hub!.handle({ type: 'scenarios' })
    expect(find('scenarios')).toEqual({ type: 'scenarios', scenarios: [], runs: [], schedules: [], schedulesUnread: false, canShare: true })

    hub!.handle({ type: 'scenarioSave', scope: 'project', scenario: { name: 'Round', stages: [], inputs: [] } })
    const saved = find('scenarioSaved')!.scenario as Message
    expect(saved).toMatchObject({ name: 'Round', scope: 'project' })
    expect(fs.existsSync(path.join(project, '.claude', 'scenarios', `${str(saved.id)}.json`))).toBe(true)
    expect((all('scenarios').at(-1)!.scenarios as Message[]).map((s) => s.name)).toEqual(['Round'])

    hub!.handle({ type: 'scenarioDuplicate', id: str(saved.id), scope: 'project' })
    hub!.handle({ type: 'scenarioPlace', id: str(saved.id), from: 'project', to: 'user', before: '' })
    expect((all('scenarios').at(-1)!.scenarios as Message[]).map((s) => [s.name, s.scope])).toEqual([['Round copy', 'project'], ['Round', 'user']])
    expect(fs.existsSync(path.join(home, 'scenarios', `${str(saved.id)}.json`))).toBe(true)

    hub!.handle({ type: 'scenarioFetch', id: str(saved.id), scope: 'user' })
    expect(find('scenarioFetched')).toMatchObject({ id: saved.id, scope: 'user', scenario: { name: 'Round' } })
    hub!.handle({ type: 'scenarioDelete', id: 'nobody', scope: 'user' })
    expect(find('scenarioOutcome')).toEqual({ type: 'scenarioOutcome', ok: false, code: 'scenarioNotDeleted' })
  })

  it('lists the runs kept on the disk, opens one, reads a step, and keeps its conversations out of the history', async () => {
    const folder = path.join(home, 'projects', slugFor(project))
    const said = (uuid: string, text: string) => ({ type: 'user', uuid, timestamp: '2026-11-20T10:00:00.000Z', message: { role: 'user', content: text } })
    writeJsonl(path.join(folder, 'card-conv.jsonl'), [said('u1', 'the card worked on the needle')])
    writeJsonl(path.join(folder, 'mine.jsonl'), [said('u2', 'my own needle')])
    const runs = new RunStore(path.join(home, 'codeside'), project)
    const record = {
      id: 'r1', scenarioId: 's1', scenarioName: 'Round', scope: 'project', startedAt: 1, finishedAt: 2, state: 'done', runFrom: '', inputs: {}, total: 1,
      headConversationId: 'head-conv', notes: [], question: null, failure: '', error: '', cost: 0, tokens: 0,
      snapshot: { version: 1, id: 's1', name: 'Round', createdAt: 0, updatedAt: 0, inputs: [], scope: 'project', head: { briefing: '', model: '', effort: '', permissionMode: 'default', onQuestion: 'head', retries: 2 }, stages: [] },
      steps: [{ key: 'k', cardId: 'c', stageId: 's', pass: 1, title: 'Card', state: 'done', conversationId: 'card-conv', startedAt: 1, finishedAt: 2, slots: {}, prompt: '', said: '', summary: '', nudges: [], verdict: 'done', verdictReason: '', handoff: '', failure: '', error: '', cost: 0, tokens: 0 }],
    }
    runs.keep(record as unknown as Parameters<RunStore['keep']>[0])
    make({ searchDir: path.join(home, 'search') })

    hub!.handle({ type: 'scenarios' })
    expect((find('scenarios')!.runs as Message[]).map((r) => r.id)).toEqual(['r1'])
    hub!.handle({ type: 'scenarioOpen', runId: 'r1' })
    expect(find('scenarioRun')).toMatchObject({ run: { id: 'r1', state: 'done' } })
    hub!.handle({ type: 'scenarioLog', runId: 'r1', key: 'k', conversationId: 'card-conv' })
    const log = find('scenarioLog')!
    expect([log.found, (log.events as Message[]).length]).toEqual([true, 1])
    hub!.handle({ type: 'scenarioRunStar', runId: 'r1', starred: true })
    expect((all('scenarios').at(-1)!.runs as Message[])[0]?.starred).toBe(true)

    hub!.handle({ type: 'history' })
    const history = await waitFor(() => find('history'))
    expect((history.conversations as Message[]).map((h) => h.id)).toEqual(['mine'])
    hub!.handle({ type: 'search', id: 'q', sessionId: 't1', scope: 'project', query: 'needle' })
    const found = await waitFor(() => find('searchResults'))
    expect((found.hits as Message[]).map((h) => h.conversationId)).toEqual(['mine'])

    hub!.handle({ type: 'scenarioRunDelete', runId: 'r1' })
    expect(all('scenarios').at(-1)!.runs).toEqual([])
    hub!.handle({ type: 'scenarioOpen', runId: 'r1' })
    expect(find('scenarioOutcome')).toEqual({ type: 'scenarioOutcome', ok: false, code: 'runGone' })
  })

  it('runs a scenario: started, live, its timeline, and its conversations kept out of the history', async () => {
    make()
    hub!.handle({
      type: 'scenarioSave',
      scope: 'project',
      scenario: { name: 'Round', inputs: [{ id: 'i', name: 'file', label: 'File', placeholder: '', required: true }], stages: [{ id: 'a', title: 'A', repeat: 1, untilDone: false, cards: [{ id: 'c', title: 'Read', prompt: 'read {{file}}', slots: [], dod: '', after: '', model: '', effort: '', permissionMode: '' }] }] },
    })
    const id = str((find('scenarioSaved')!.scenario as Message).id)
    hub!.handle({ type: 'scenarioRun', id, scope: 'project', inputs: {} })
    expect(await waitFor(() => find('scenarioOutcome'))).toEqual({ type: 'scenarioOutcome', ok: false, code: 'scenarioMissingInput' })

    hub!.handle({ type: 'scenarioRun', id, scope: 'project', inputs: { file: 'a.ts' } })
    const runId = str((await waitFor(() => find('scenarioStarted'))).runId)
    expect((all('scenarioLive').at(-1)!.runs as Message[]).map((r) => r.id)).toEqual([runId])
    hub!.handle({ type: 'scenarioRunDelete', runId })
    expect(all('scenarioOutcome').at(-1)).toEqual({ type: 'scenarioOutcome', ok: false, code: 'runBusy' })

    const done = await waitFor(() => find('scenarioRun', (m) => (m.run as Message).state === 'done'), 15_000)
    const run = done.run as { steps: { summary: string; conversationId: string }[]; headConversationId: string }
    expect(run.steps[0]?.summary).toBe('did: read a.ts')
    expect((all('scenarioLive').at(-1)!.runs as Message[])).toEqual([])
    expect((all('scenarios').at(-1)!.runs as Message[]).map((r) => [r.id, r.state])).toEqual([[runId, 'done']])

    // The conversations the run held are not the person's.
    const folder = path.join(home, 'projects', slugFor(project))
    writeJsonl(path.join(folder, `${run.steps[0].conversationId}.jsonl`), [{ type: 'user', uuid: 'u1', message: { content: 'read a.ts' } }])
    writeJsonl(path.join(folder, 'mine.jsonl'), [{ type: 'user', uuid: 'u2', message: { content: 'hello' } }])
    hub!.handle({ type: 'history' })
    expect(((await waitFor(() => find('history'))).conversations as Message[]).map((h) => h.id)).toEqual(['mine'])
  })

  it('pauses, resumes and picks up a scenario run', async () => {
    make()
    const save = (name: string, prompts: string[]) => {
      hub!.handle({
        type: 'scenarioSave',
        scope: 'project',
        scenario: { name, inputs: [], stages: [{ id: 'a', title: 'A', repeat: 1, untilDone: false, cards: prompts.map((prompt, i) => ({ id: `c${i}`, title: `Card ${i}`, prompt, slots: [], dod: '', after: '', model: '', effort: '', permissionMode: '' })) }] },
      })
      return str((all('scenarioSaved').at(-1)!.scenario as Message).id)
    }
    const runOf = (runId: string, state: string) => find('scenarioRun', (m) => (m.run as Message).id === runId && (m.run as Message).state === state)

    hub!.handle({ type: 'scenarioRun', id: save('Hang', ['HANG here']), scope: 'project', inputs: {} })
    const hanging = str((await waitFor(() => find('scenarioStarted'))).runId)
    await waitFor(() => find('scenarioRun', (m) => ((m.run as { steps: { state: string }[] }).steps[0]?.state ?? '') === 'running'), 10_000)
    hub!.handle({ type: 'scenarioPause', runId: hanging })
    await waitFor(() => runOf(hanging, 'paused'), 5_000)
    hub!.handle({ type: 'scenarioResume', runId: hanging })
    await waitFor(() => runOf(hanging, 'done'), 15_000)

    posted = []
    hub!.handle({ type: 'scenarioRun', id: save('Fails', ['look', 'CANNOT do it']), scope: 'project', inputs: {} })
    const failing = str((await waitFor(() => find('scenarioStarted'))).runId)
    await waitFor(() => runOf(failing, 'failed'), 15_000)
    hub!.handle({ type: 'scenarioContinue', runId: failing })
    await waitFor(() => runOf(failing, 'done'), 15_000)
    hub!.handle({ type: 'scenarioContinue', runId: failing })
    expect(await waitFor(() => find('scenarioOutcome'))).toEqual({ type: 'scenarioOutcome', ok: false, code: 'runNotResumable' })
  })

  it('writes a scenario from a description as a draft, says why when it cannot, and drops a cancelled one', async () => {
    const skill = path.join(project, '.claude', 'skills', 'fake-skill')
    fs.mkdirSync(skill, { recursive: true })
    fs.writeFileSync(path.join(skill, 'SKILL.md'), '---\ndescription: A skill\ndisable-model-invocation: true\n---\nBody')
    make()
    hub!.handle({ type: 'scenarioDraft', id: 'd1', description: 'review the code' })
    const drafted = await waitFor(() => find('scenarioDrafted', (m) => m.id === 'd1'), 10_000)
    const scenario = drafted.scenario as Scenario
    expect(scenario.name).toContain('review the code')
    expect(scenario.name).toContain('/skills)')
    expect(scenario).toMatchObject({ id: '', scope: 'project', head: { onQuestion: 'head', retries: 5 } })
    expect(scenario.stages).toHaveLength(1)
    expect(scenario.stages[0].cards[0].prompt).toBe('Work on {{ticket}} with [[plan]].')
    expect(fs.existsSync(path.join(project, '.claude', 'scenarios'))).toBe(false)

    hub!.handle({ type: 'scenarioDraft', id: 'd2', description: 'refuse please' })
    expect(await waitFor(() => find('scenarioDrafted', (m) => m.id === 'd2'), 10_000)).toEqual({ type: 'scenarioDrafted', id: 'd2', error: 'Not logged in' })

    hub!.handle({ type: 'scenarioDraft', id: 'd3', description: 'hang forever' })
    await new Promise((resolve) => setTimeout(resolve, 300))
    hub!.handle({ type: 'scenarioDraftCancel', id: 'd3' })
    await new Promise((resolve) => setTimeout(resolve, 500))
    expect(find('scenarioDrafted', (m) => m.id === 'd3')).toBeUndefined()
  }, 30_000)

  it('starts a scheduled scenario once when its hour comes, and drops a single hour that ran', async () => {
    make({ scenarioClockMs: 100 })
    hub!.handle({
      type: 'scenarioSave',
      scope: 'project',
      scenario: { name: 'Morning', inputs: [], stages: [{ id: 'a', title: 'A', repeat: 1, untilDone: false, cards: [{ id: 'c', title: 'Card', prompt: 'look around', slots: [], dod: '', after: '', model: '', effort: '', permissionMode: '' }] }] },
    })
    const saved = find('scenarioSaved')!.scenario as Message
    hub!.handle({ type: 'scenarioSchedule', scenarioId: str(saved.id), scope: 'project', scheduleId: '', at: 0, repeat: 'once', weekday: 1, inputs: {} })
    const listed = await waitFor(() => find('scenarios', (m) => (m.schedules as unknown[]).length === 1))
    const [hour] = listed.schedules as { id: string; nextAt: number }[]
    expect(hour.nextAt).toBeGreaterThan(Date.now())

    const file = path.join(home, 'codeside', 'scenario-schedules', projectKey(project), 'schedules.json')
    const stored = JSON.parse(fs.readFileSync(file, 'utf8')) as { nextAt: number }[]
    stored[0].nextAt = Date.now() - 1_000
    fs.writeFileSync(file, JSON.stringify(stored))

    const started = await waitFor(() => find('scenarioStarted'), 10_000)
    expect(started.scheduled).toBe(true)
    const run = await waitFor(() => find('scenarioRun', (m) => (m.run as Message).state === 'done'), 20_000)
    expect((run.run as Message).runFrom).toBe(hour.id)
    expect(all('scenarioStarted')).toHaveLength(1)
    expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual([])
  }, 40_000)

  it('runs queued scenarios one after another, stops on a failure and says so in the corner', async () => {
    const said: string[] = []
    const editor = { notify: (text: string) => said.push(text) } as unknown as HubOptions['editor']
    make({ editor })
    const save = (name: string, prompt: string): { id: string; scope: string } => {
      posted.length = 0
      hub!.handle({
        type: 'scenarioSave',
        scope: 'project',
        scenario: { name, inputs: [], stages: [{ id: 'a', title: 'A', repeat: 1, untilDone: false, cards: [{ id: 'c', title: 'Card', prompt, slots: [], dod: '', after: '', model: '', effort: '', permissionMode: '' }] }] },
      })
      const saved = find('scenarioSaved')!.scenario as Message
      return { id: str(saved.id), scope: str(saved.scope) }
    }
    const first = save('First', 'look around')
    const failing = save('Failing', 'CANNOT do it')
    const last = save('Last', 'look again')
    posted.length = 0
    for (const one of [first, failing, last]) hub!.handle({ type: 'scenarioQueue', ...one, inputs: {}, afterSuccess: true })

    const queueOf = (m: Message) => m.queue as { waiting: { scenarioName: string }[]; held: boolean; heldName: string; runName: string }
    const held = await waitFor(() => find('scenarioQueue', (m) => queueOf(m).held), 30_000)
    expect(queueOf(held)).toMatchObject({ heldName: 'Failing', waiting: [{ scenarioName: 'Last' }] })
    const started = all('scenarioStarted')
    expect(started).toHaveLength(2)
    expect(started.every((m) => m.scheduled === true)).toBe(true)
    expect(said.some((line) => line.startsWith('First') && line.endsWith(': finished'))).toBe(true)
    expect(said).toContain('Scenario queue: Stopped: Failing did not finish. Nothing after it will start.')

    hub!.handle({ type: 'scenarioQueueGoOn' })
    await waitFor(() => all('scenarioStarted').length === 3 || undefined, 10_000)
    await waitFor(() => find('scenarioQueue', (m) => queueOf(m).waiting.length === 0 && queueOf(m).runName === 'Last'), 10_000)

    hub!.handle({ type: 'scenarioQueue', id: 'gone', scope: 'project', inputs: {}, afterSuccess: true })
    expect(find('scenarioOutcome')).toEqual({ type: 'scenarioOutcome', ok: false, code: 'scenarioGone' })
  }, 60_000)

  it("passes the person's words to a run's main thread, and says when the run is over", async () => {
    make()
    hub!.handle({
      type: 'scenarioSave',
      scope: 'project',
      scenario: { name: 'Talk', inputs: [], stages: [{ id: 'a', title: 'A', repeat: 1, untilDone: false, cards: [{ id: 'c', title: 'Card', prompt: 'HANG here', slots: [], dod: '', after: '', model: '', effort: '', permissionMode: '' }] }] },
    })
    hub!.handle({ type: 'scenarioRun', id: str((find('scenarioSaved')!.scenario as Message).id), scope: 'project', inputs: {} })
    const runId = str((await waitFor(() => find('scenarioStarted'))).runId)
    await waitFor(() => find('scenarioRun', (m) => ((m.run as { steps: { state: string }[] }).steps[0]?.state ?? '') === 'running'), 10_000)
    hub!.handle({ type: 'scenarioTell', runId, text: 'how is it going?' })
    const heard = await waitFor(() => find('scenarioRun', (m) => (m.run as { notes: { text: string }[] }).notes.some((n) => n.text === 'Noted.')), 10_000)
    expect((heard.run as { notes: { who?: string; text: string }[] }).notes.find((n) => n.who === 'person')?.text).toBe('how is it going?')
    hub!.handle({ type: 'scenarioStop', runId })
    await waitFor(() => find('scenarioRun', (m) => (m.run as Message).state === 'stopped'), 10_000)
    hub!.handle({ type: 'scenarioTell', runId, text: 'too late' })
    expect(find('scenarioOutcome')).toEqual({ type: 'scenarioOutcome', ok: false, code: 'runOver' })
  })

  it('tells the page when the CLI is missing', async () => {
    make({ executable: path.join(home, 'no-such-claude') }).handle({ type: 'checkAuth' })
    expect(await waitFor(() => find('auth'))).toMatchObject({ installed: false, loggedIn: false })
  })

  it('runs a turn: echo, status, the agent’s events, back to idle', async () => {
    const tabs: SavedTabs[] = []
    make({ tabStore: { get: () => undefined, set: (value) => tabs.push(value) } })
    hub!.handle({ type: 'prompt', sessionId: 't1', id: 'p1', text: 'hello' })
    await waitFor(() => find('agent', (m) => (m.event as Message).type === 'result'))

    expect(find('promptEcho')).toMatchObject({ sessionId: 't1', id: 'p1', text: 'hello' })
    expect(find('promptReceived')).toEqual({ type: 'promptReceived', sessionId: 't1', id: 'p1' })
    expect(all('status').map((m) => m.state)).toEqual(['running', 'idle'])
    expect(find('conversation')).toEqual({ type: 'conversation', sessionId: 't1', conversationId: 'fake-session-1' })
    const answer = find('agent', (m) => (m.event as Message).type === 'assistant')!.event as { message: { content: { text: string }[] } }
    expect(answer.message.content[0].text).toBe('echo: hello')
    expect(tabs.at(-1)?.tabs).toEqual([expect.objectContaining({ id: 't1', conversationId: 'fake-session-1' })])
    // Usage is asked for after every turn.
    expect(await waitFor(() => find('usage', (m) => m.account === ''))).toEqual({
      type: 'usage',
      account: '',
      session: { percent: 42, resets: '2026-11-20T00:00:00Z' },
      contextWindow: 200000,
    })
  })

  it('reads a ~ at the start of the executable path as the home folder', async () => {
    const savedHome = process.env.HOME
    process.env.HOME = home
    try {
      fs.mkdirSync(path.join(home, 'bin'))
      fs.symlinkSync(fakeClaude(), path.join(home, 'bin', 'claude'))
      make({ executable: '~/bin/claude' }).handle({ type: 'prompt', sessionId: 't1', id: 'p1', text: 'hello' })
      await waitFor(() => find('agent', (m) => (m.event as Message).type === 'result'))
    } finally {
      process.env.HOME = savedHome
    }
  })

  it('adds the editor’s note to a message, but not to a slash command', async () => {
    const editor = {
      isDark: () => false,
      language: () => 'fr-FR',
      monoFamily: () => 'Mono',
      snapshot: () => ({ path: 'src/a.ts', name: 'a.ts', selection: { startLine: 1, endLine: 2, text: 'code' } }),
      runInTerminal: () => Promise.resolve(),
      setExecutablePath: () => Promise.resolve(),
      trash: () => Promise.resolve(),
      saveAll: () => Promise.resolve(),
      openFile: () => {},
      openExternal: () => {},
      clipboardWrite: () => {},
      isAway: () => false,
      playSound: () => {},
    }
    make({ editor })
    hub!.handle({ type: 'prompt', sessionId: 't1', id: 'p1', text: 'look', editor: true })
    await waitFor(() => find('agent', (m) => (m.event as Message).type === 'result'))
    expect(find('promptEcho')).toMatchObject({ editor: { path: 'src/a.ts', name: 'a.ts', from: 1, to: 2 } })
    const reply = find('agent', (m) => (m.event as Message).type === 'assistant')!.event as { message: { content: { text: string }[] } }
    expect(reply.message.content[0].text).toContain('The user selected the lines 1 to 2 from src/a.ts:\ncode')

    posted = []
    hub!.handle({ type: 'prompt', sessionId: 't1', id: 'p2', text: '/compact', editor: true })
    await waitFor(() => find('agent', (m) => (m.event as Message).type === 'result'))
    expect(find('promptEcho')).not.toHaveProperty('editor')
  })

  it('shows a permission card and passes the decision to the CLI', async () => {
    make().handle({ type: 'prompt', sessionId: 't1', id: 'p1', text: 'ask permission' })
    const card = await waitFor(() => find('permission'))
    expect(card).toEqual({
      type: 'permission',
      id: 'perm-1',
      sessionId: 't1',
      toolName: 'Bash',
      target: 'wants to run a command',
      command: 'ls -la',
      mode: 'manual',
      reason: 'needs approval',
    })
    hub!.handle({ type: 'permissionDecision', id: 'perm-1', decision: 'deny' })
    expect(find('permissionResolved')).toEqual({ type: 'permissionResolved', sessionId: 't1', id: 'perm-1', decision: 'deny' })
    const reply = await waitFor(() => find('agent', (m) => (m.event as Message).type === 'assistant'))
    expect((reply.event as { message: { content: { text: string }[] } }).message.content[0].text).toBe('permission: deny (The user declined.)')
  })

  it('rejoins a running turn and draws its waiting permission for a page that was reloaded, and neither once it is over', async () => {
    make().handle({ type: 'prompt', sessionId: 't1', id: 'p1', text: 'ask permission' })
    const card = await waitFor(() => find('permission'))
    posted = []
    hub!.handle({ type: 'ready' })
    expect(await waitFor(() => find('permission'))).toEqual(card)
    expect(find('status')).toEqual({ type: 'status', sessionId: 't1', state: 'running' })

    hub!.handle({ type: 'permissionDecision', id: 'perm-1', decision: 'allow' })
    await waitFor(() => find('status', (m) => m.state === 'idle'))
    posted = []
    hub!.handle({ type: 'ready' })
    await waitFor(() => find('activeTab'))
    expect(find('permission')).toBeUndefined()
    expect(find('status')).toBeUndefined()
  })

  it('remembers only what the CLI offered, and offers no "always" when it offered nothing or forbids it', async () => {
    const replyTo = async (text: string, sessionId: string): Promise<string> => {
      hub!.handle({ type: 'prompt', sessionId, id: `p-${sessionId}`, text })
      await waitFor(() => find('permission', (m) => m.sessionId === sessionId))
      hub!.handle({ type: 'permissionDecision', id: 'perm-1', decision: 'always' })
      const reply = await waitFor(() => find('agent', (m) => m.sessionId === sessionId && (m.event as Message).type === 'assistant'))
      return (reply.event as { message: { content: { text: string }[] } }).message.content[0].text
    }
    make()
    expect(await replyTo('ask permission', 't1')).toBe('permission: allow remembered')
    expect(find('permission', (m) => m.sessionId === 't1')).not.toHaveProperty('rememberable')
    expect(await replyTo('ask permission unrememberable', 't2')).toBe('permission: allow')
    expect(find('permission', (m) => m.sessionId === 't2')).toMatchObject({ rememberable: false })
    expect(await replyTo('ask permission nothing to remember', 't3')).toBe('permission: allow')
    expect(find('permission', (m) => m.sessionId === 't3')).toMatchObject({ rememberable: false })
  })

  it('tells the status bar what the tabs do, and puts a tab on screen from it', async () => {
    const said: (StatusSummary | undefined)[] = []
    make({ editor: { ...editorStub(), statusSummary: (summary) => said.push(summary) } })
    hub!.handle({ type: 'newSession', sessionId: 't1', kind: 'main', title: 'Fix' })
    hub!.handle({ type: 'prompt', sessionId: 't1', id: 'p1', text: 'ask permission' })
    await waitFor(() => find('permission'))
    await waitFor(() => (said.at(-1)?.kind === 'waiting' ? true : undefined))
    expect(said.at(-1)).toMatchObject({ text: '$(bell) Claude: 1 waiting for you', focus: 't1' })
    expect(said.map((summary) => summary?.kind)).toContain('running')
    hub!.handle({ type: 'permissionDecision', id: 'perm-1', decision: 'deny' })
    await waitFor(() => (said.length > 0 && said.at(-1) === undefined ? true : undefined))

    posted = []
    hub!.showTab('t1')
    hub!.showTab('none')
    expect(all('activeTab')).toEqual([{ type: 'activeTab', sessionId: 't1' }])
  })

  it('puts files, folders and selections from the editor in the field, kept until the page is ready', async () => {
    fs.mkdirSync(path.join(project, 'docs'), { recursive: true })
    fs.writeFileSync(path.join(project, 'a.ts'), '')
    fs.writeFileSync(path.join(project, 'shot.PNG'), '')
    make()
    hub!.addPaths(['a.ts', 'docs', 'shot.PNG', 'gone.ts'].map((name) => path.join(project, name)))
    hub!.sendSelection({ path: 'a.ts', startLine: 1, startColumn: 1, endLine: 2, endColumn: 1, wholeLines: true })
    expect(find('picked')).toBeUndefined()

    hub!.handle({ type: 'ready' })
    await waitFor(() => find('selection'))
    expect(all('picked')).toEqual([
      { type: 'picked', kind: 'file', value: 'a.ts' },
      { type: 'picked', kind: 'dir', value: 'docs' },
      { type: 'picked', kind: 'img', value: 'shot.PNG' },
    ])
    expect(posted.indexOf(find('activeTab')!)).toBeLessThan(posted.indexOf(find('picked')!))

    posted = []
    const outside = path.join(home, 'notes.md')
    fs.writeFileSync(outside, '')
    hub!.addPaths([outside])
    expect(all('picked')).toEqual([{ type: 'picked', kind: 'file', value: outside }])
  })

  it('starts nothing for a message whose tab was closed before it reached the process', async () => {
    const argsFile = path.join(home, 'args.jsonl')
    process.env.FAKE_CLAUDE_ARGS = argsFile
    try {
      const saveAll = () => new Promise<void>((resolve) => setTimeout(resolve, 100))
      make({ editor: { ...editorStub(), saveAll } })
      hub!.handle({ type: 'prompt', sessionId: 't1', id: 'p1', text: 'hello' })
      hub!.handle({ type: 'closeSession', sessionId: 't1' })
      await new Promise((resolve) => setTimeout(resolve, 600))
      const launches = fs.existsSync(argsFile) ? fs.readFileSync(argsFile, 'utf8').split('\n').filter((line) => line.includes('--print')) : []
      expect(launches).toEqual([])
      expect(find('error')).toBeUndefined()
    } finally {
      delete process.env.FAKE_CLAUDE_ARGS
    }
  })

  it('hands two messages sent in a row to the process in the order they were sent', async () => {
    let saves = 0
    // The first save is the slow one: the second message must not overtake it.
    const saveAll = () => new Promise<void>((resolve) => setTimeout(resolve, ++saves === 1 ? 150 : 0))
    make({ editor: { ...editorStub(), saveAll } })
    hub!.handle({ type: 'prompt', sessionId: 't1', id: 'p1', text: 'first' })
    hub!.handle({ type: 'prompt', sessionId: 't1', id: 'p2', text: 'second' })
    const echoes = () =>
      all('agent').filter((m) => (m.event as Message).type === 'assistant').map(
        (m) => ((m.event as { message: { content: { text: string }[] } }).message.content[0]?.text ?? ''),
      )
    await waitFor(() => (echoes().length === 2 ? true : undefined))
    expect(echoes()).toEqual(['echo: first', 'echo: second'])
  })

  it('answers the paperclip with the paths chosen in the dialog, and a drop with the paths dropped', async () => {
    fs.mkdirSync(path.join(project, 'docs'), { recursive: true })
    fs.writeFileSync(path.join(project, 'a.ts'), '')
    let chosen: string[] = [path.join(project, 'a.ts'), path.join(project, 'docs')]
    make({ editor: { ...editorStub(), pickPaths: () => Promise.resolve(chosen) } }).handle({ type: 'ready' })
    await waitFor(() => find('activeTab'))

    posted = []
    hub!.handle({ type: 'pick' })
    await waitFor(() => (all('picked').length === 2 ? true : undefined))
    expect(all('picked')).toEqual([
      { type: 'picked', kind: 'file', value: 'a.ts' },
      { type: 'picked', kind: 'dir', value: 'docs' },
    ])

    posted = []
    chosen = []
    hub!.handle({ type: 'pick' })
    hub!.handle({ type: 'dropped', paths: [path.join(project, 'a.ts'), 42, path.join(project, 'gone.ts')] })
    await new Promise((resolve) => setTimeout(resolve, 20))
    expect(all('picked')).toEqual([{ type: 'picked', kind: 'file', value: 'a.ts' }])
  })

  it('puts the problems of a file in the field: the lines for one, the file for several', async () => {
    const file = path.join(project, 'src', 'a.ts')
    const problem = { line: 12, column: 5, endLine: 13, severity: 'error' as const, code: 'TS2322', source: 'ts', message: 'Bad type.' }
    make()
    hub!.sendProblems(file, [problem])
    expect(find('fieldText')).toBeUndefined()
    hub!.handle({ type: 'ready' })
    await waitFor(() => find('fieldText'))
    expect(find('selection')).toEqual({ type: 'selection', path: path.join('src', 'a.ts'), startLine: 12, startColumn: 1, endLine: 13, endColumn: 1, wholeLines: true })
    expect(find('fieldText')).toEqual({ type: 'fieldText', text: 'Fix this problem: error TS2322 (ts): Bad type.' })
    expect(posted.indexOf(find('selection')!)).toBeLessThan(posted.indexOf(find('fieldText')!))

    posted = []
    hub!.sendProblems(file, [problem, { ...problem, line: 2, severity: 'warning' }])
    expect(find('picked')).toEqual({ type: 'picked', kind: 'file', value: path.join('src', 'a.ts') })
    expect(find('fieldText')?.text).toContain('- L2:5 warning TS2322')
    hub!.sendProblems(file, [])
    expect(all('fieldText')).toHaveLength(1)
  })

  it('puts a terminal selection in the field as a code block, nothing for an empty one', async () => {
    make().handle({ type: 'ready' })
    await waitFor(() => find('activeTab'))
    hub!.sendTerminalText('  \n')
    hub!.sendTerminalText('$ ls\na.ts\n')
    expect(all('fieldText')).toEqual([{ type: 'fieldText', text: '```text\n$ ls\na.ts\n```' }])
  })

  it('lets an idle tab\'s process go after the delay, and resumes the conversation on the next message', async () => {
    const argsFile = path.join(home, 'args.jsonl')
    process.env.FAKE_CLAUDE_ARGS = argsFile
    let minutes: unknown = 30
    try {
      make({ editor: { ...editorStub(), idleSleepMinutes: () => minutes } })
      hub!.handle({ type: 'prompt', sessionId: 't1', id: 'p1', text: 'hello' })
      await waitFor(() => find('status', (m) => m.sessionId === 't1' && m.state === 'idle'))
      const later = Date.now() + 30 * 60_000
      hub!.sleepIdle(later)
      expect(find('processReplaced')).toBeUndefined()

      writeJsonl(path.join(home, 'projects', slugFor(project), 'fake-session-1.jsonl'), [{ type: 'user', uuid: 'u1', message: { content: 'hello' } }])
      minutes = 0
      hub!.sleepIdle(later)
      expect(find('processReplaced')).toBeUndefined()
      minutes = 30
      hub!.sleepIdle(Date.now() + 29 * 60_000)
      expect(find('processReplaced')).toBeUndefined()
      hub!.sleepIdle(later)
      expect(find('processReplaced')).toEqual({ type: 'processReplaced', sessionId: 't1' })

      posted = []
      hub!.handle({ type: 'prompt', sessionId: 't1', id: 'p2', text: 'again' })
      await waitFor(() => find('status', (m) => m.sessionId === 't1' && m.state === 'idle'))
      const launches = fs.readFileSync(argsFile, 'utf8').trim().split('\n').map((line) => JSON.parse(line) as string[]).filter((args) => args[0] === '--print' && !args.includes('--safe-mode'))
      expect(launches).toHaveLength(2)
      expect(launches.at(-1)).toEqual(expect.arrayContaining(['--resume', 'fake-session-1']))
    } finally {
      delete process.env.FAKE_CLAUDE_ARGS
    }
  })

  it('says what a turn did to the files before its result, Bash included', async () => {
    const git = (...args: string[]) => execFileSync('git', args, { cwd: project, stdio: 'ignore' })
    git('init', '-q')
    git('config', 'user.email', 'test@example.com')
    git('config', 'user.name', 'Test')
    fs.writeFileSync(path.join(project, 'a.txt'), 'old\n')
    git('add', '.')
    git('commit', '-q', '-m', 'start')

    make().handle({ type: 'prompt', sessionId: 't1', id: 'p1', text: 'BASH-WRITE a.txt new' })
    await waitFor(() => find('agent', (m) => (m.event as Message).type === 'result'))
    const agent = posted.filter((m) => m.type === 'agent').map((m) => m.event as Message)
    const settled = agent.findIndex((event) => event.type === 'files_settled')
    expect(settled).toBeGreaterThan(-1)
    expect(settled).toBeLessThan(agent.findIndex((event) => event.type === 'result'))
    expect(agent[settled]).toEqual({
      type: 'files_settled',
      turn: find('promptEcho')!.uuid,
      files: [{ path: path.join(project, 'a.txt'), added: 1, removed: 1, edits: [{ kind: 'patch', hunks: [{ oldStart: 1, newStart: 1, lines: ['-old', '+new'] }] }] }],
    })

    posted = []
    hub!.handle({ type: 'prompt', sessionId: 't1', id: 'p2', text: 'nothing to change' })
    await waitFor(() => find('agent', (m) => (m.event as Message).type === 'result'))
    expect(find('agent', (m) => (m.event as Message).type === 'files_settled')).toBeUndefined()
  })

  it('plays a turn\'s footprint again with its conversation, and forgets it with the conversation', async () => {
    const git = (...args: string[]) => execFileSync('git', args, { cwd: project, stdio: 'ignore' })
    git('init', '-q')
    fs.writeFileSync(path.join(project, '.gitignore'), '*\n')
    const trash = (files: string[]) => Promise.resolve(files.forEach((file) => fs.rmSync(file, { recursive: true, force: true })))
    make({ editor: { ...editorStub(), trash } }).handle({ type: 'prompt', sessionId: 't1', id: 'p1', text: 'BASH-WRITE out/a.txt hello' })
    await waitFor(() => find('agent', (m) => (m.event as Message).type === 'result'))
    const turn = String(find('promptEcho')!.uuid)
    expect(find('agent', (m) => (m.event as Message).type === 'files_settled')).toBeUndefined()

    fs.writeFileSync(path.join(project, '.gitignore'), '')
    posted = []
    hub!.handle({ type: 'prompt', sessionId: 't1', id: 'p2', text: 'BASH-WRITE out/b.txt again' })
    await waitFor(() => find('agent', (m) => (m.event as Message).type === 'result'))
    const second = String(find('promptEcho')!.uuid)
    expect(find('agent', (m) => (m.event as Message).type === 'files_settled')).toBeDefined()

    const transcript = path.join(home, 'projects', slugFor(project), 'played.jsonl')
    writeJsonl(transcript, [
      { type: 'user', uuid: turn, message: { role: 'user', content: 'first' } },
      { type: 'assistant', uuid: 'a1', message: { content: [{ type: 'text', text: 'written' }] } },
      { type: 'user', uuid: second, message: { role: 'user', content: 'second' } },
      { type: 'assistant', uuid: 'a2', message: { content: [{ type: 'text', text: 'written' }] } },
    ])
    posted = []
    hub!.handle({ type: 'resumeSession', sessionId: 't2', conversationId: 'played', title: 'played' })
    const replayed = posted.filter((m) => m.type === 'agent' && m.sessionId === 't2').map((m) => m.event as Message)
    expect(replayed.map((event) => event.type)).toEqual(['user', 'assistant', 'user', 'assistant', 'files_settled'])
    expect(replayed.at(-1)).toMatchObject({ turn: second, files: [{ path: path.join(project, 'out', 'b.txt'), created: true }] })

    const footprints = path.join(home, 'codeside', 'footprints')
    const kept = () => fs.readdirSync(footprints).flatMap((dir) => fs.readdirSync(path.join(footprints, dir)))
    // A fork carries its source's messages under the same uuids: deleting the source keeps what the fork holds.
    writeJsonl(path.join(path.dirname(transcript), 'fork.jsonl'), [{ type: 'user', uuid: second, message: { role: 'user', content: 'second' } }])
    hub!.handle({ type: 'closeSession', sessionId: 't2' })
    hub!.handle({ type: 'deleteConversation', id: 'played' })
    await waitFor(() => find('historyDeleted', (m) => m.id === 'played'))
    expect(kept()).toEqual([`${second}.json`])

    hub!.handle({ type: 'deleteConversation', id: 'fork' })
    await waitFor(() => (kept().length === 0 ? true : undefined))
  })

  it('refuses a control request it does not know rather than leave the CLI waiting', async () => {
    make().handle({ type: 'prompt', sessionId: 't1', id: 'p1', text: 'unknown control' })
    const reply = await waitFor(() => find('agent', (m) => (m.event as Message).type === 'assistant'))
    expect((reply.event as { message: { content: { text: string }[] } }).message.content[0].text).toBe('refused: Not supported by this panel')
    expect(find('permission')).toBeUndefined()
  })

  it('keeps settings in the store and echoes them to the page', () => {
    let stored: SettingsData | undefined
    make({ store: { get: () => stored, set: (value) => (stored = value) } })
    hub!.handle({ type: 'setTheme', theme: 'dark' })
    hub!.handle({ type: 'setSpellcheck', on: true })
    hub!.handle({ type: 'setHiddenIndicators', hidden: ['cost', 3] })
    hub!.handle({ type: 'setDefaultModel', model: 'opus' })
    expect(stored).toMatchObject({ theme: 'dark', spellcheck: true, hiddenIndicators: ['cost', '3'], newTabModel: 'opus', model: '' })
    expect(all('newTabDefaults').at(-1)).toMatchObject({ model: 'opus', startingModel: 'opus', unpinnedModel: '' })
    expect(find('theme')).toEqual({ type: 'theme', theme: 'dark', ideDark: true })
    expect(find('spellcheck')).toEqual({ type: 'spellcheck', on: true })
    expect(find('indicators')).toEqual({ type: 'indicators', hidden: ['cost', '3'] })
  })

  it('marks a running turn in the saved tabs, and tells a tab VSCode was closed on once', async () => {
    const writes: SavedTabs[] = []
    make({ tabStore: { get: () => undefined, set: (value) => writes.push(value) } }).handle({ type: 'prompt', sessionId: 't1', id: 'p1', text: 'hello' })
    await waitFor(() => find('status', (m) => m.state === 'idle'))
    expect(writes.some((w) => w.tabs.some((t) => t.id === 't1' && t.running === true))).toBe(true)
    expect(writes.at(-1)?.tabs.find((t) => t.id === 't1')).not.toHaveProperty('running')
    hub!.dispose()

    let saved: SavedTabs = {
      tabs: [
        { id: 't1', title: 'Cut short', model: '', effort: '', mode: 'manual', running: true },
        { id: 't2', title: 'At rest', model: '', effort: '', mode: 'manual' },
      ],
      activeTab: 't1',
      drafts: {},
    }
    posted = []
    make({ tabStore: { get: () => saved, set: (value) => (saved = value) } }).handle({ type: 'ready' })
    await waitFor(() => find('project'))
    expect(all('error')).toEqual([{ type: 'error', sessionId: 't1', message: 'CODESIDE|turnLostOnRestart' }])
    expect(saved.tabs.every((t) => !t.running)).toBe(true)

    posted = []
    hub!.handle({ type: 'ready' })
    await waitFor(() => find('project'))
    expect(all('error')).toEqual([])
  })

  it('brings back the saved tabs and drafts, unless restoring is off', async () => {
    const savedTabs: SavedTabs = {
      tabs: [{ id: 't1', title: 'Old tab', model: 'opus', effort: '', mode: 'plan' }],
      activeTab: 't1',
      drafts: { t1: { text: 'half-written' } },
    }
    make({ tabStore: { get: () => savedTabs, set: () => {} } }).handle({ type: 'ready' })
    await waitFor(() => find('project'))
    expect(find('sessions')).toMatchObject({ sessions: [{ id: 't1', title: 'Old tab', status: 'idle' }] })
    expect(find('activeTab')).toEqual({ type: 'activeTab', sessionId: 't1' })
    expect(find('drafts')).toEqual({ type: 'drafts', drafts: { t1: { text: 'half-written' } } })
    hub!.dispose()
    posted = []

    make({
      store: { get: () => ({ restoreTabs: false }), set: () => {} },
      tabStore: { get: () => savedTabs, set: () => {} },
    }).handle({ type: 'closeSession', sessionId: 'nothing' })
    expect(find('sessions')).toEqual({ type: 'sessions', sessions: [] })
  })

  it('reopens a past conversation on the model it was had with', () => {
    writeJsonl(path.join(home, 'projects', slugFor(project), 'conv-1.jsonl'), [
      { type: 'user', uuid: 'u1', message: { role: 'user', content: 'question' } },
      { type: 'assistant', uuid: 'a1', message: { model: 'claude-old', content: [{ type: 'text', text: 'answer' }] } },
    ])
    make().handle({ type: 'history' })
    expect(find('history')).toMatchObject({ conversations: [{ id: 'conv-1', title: 'question', messages: 1 }], canDelete: false })

    hub!.handle({ type: 'resumeSession', sessionId: 't1', conversationId: 'conv-1', title: 'question' })
    expect(find('model')).toEqual({ type: 'model', sessionId: 't1', model: 'claude-old', applied: true, born: true })
    expect(all('agent').map((m) => (m.event as Message).uuid)).toEqual(['u1', 'a1'])
    expect(find('replayFinished')).toEqual({ type: 'replayFinished', sessionId: 't1' })

    hub!.handle({ type: 'resumeSession', sessionId: 't2', conversationId: 'gone' })
    expect(find('error', (m) => m.sessionId === 't2')).toMatchObject({ message: 'CODESIDE|conversationGone' })
  })

  it('refuses to trash a conversation a tab holds', async () => {
    const trashed: string[][] = []
    writeJsonl(path.join(home, 'projects', slugFor(project), 'conv-1.jsonl'), [{ type: 'user', message: { content: 'q' } }])
    make({
      editor: {
        isDark: () => true, language: () => 'en', monoFamily: () => '', snapshot: () => undefined,
        runInTerminal: () => Promise.resolve(), setExecutablePath: () => Promise.resolve(),
        trash: (paths) => { trashed.push(paths); return Promise.resolve() },
        saveAll: () => Promise.resolve(), openFile: () => {}, openExternal: () => {}, clipboardWrite: () => {},
        isAway: () => false, playSound: () => {},
      },
    })
    hub!.handle({ type: 'resumeSession', sessionId: 't1', conversationId: 'conv-1' })
    hub!.handle({ type: 'deleteConversation', id: 'conv-1' })
    expect(await waitFor(() => find('historyDeleted'))).toEqual({ type: 'historyDeleted', id: 'conv-1', outcome: 'open' })
    expect(trashed).toEqual([])

    hub!.handle({ type: 'closeSession', sessionId: 't1' })
    hub!.handle({ type: 'deleteConversation', id: 'conv-1' })
    await waitFor(() => (all('historyDeleted').length === 2 ? true : undefined))
    expect(all('historyDeleted')[1]).toMatchObject({ outcome: 'trashed' })
    expect(trashed).toEqual([[path.join(home, 'projects', slugFor(project), 'conv-1.jsonl')]])
  })

  it('routes the plugins screen to the CLI', async () => {
    make().handle({ type: 'pluginList' })
    hub!.handle({ type: 'marketplaceList' })
    await waitFor(() => (find('plugins') && find('marketplaces') ? true : undefined))
    expect((find('plugins') as { installed: unknown[] }).installed).toHaveLength(2)
  })

  it('answers the statistics tab and keeps the book in its file', async () => {
    const statsFile = path.join(home, 'stats', 'statistics.json')
    make({ statsFile, ideName: 'Test IDE' }).handle({ type: 'prompt', sessionId: 't1', id: 'p1', text: '/compact' })
    await waitFor(() => find('agent', (m) => (m.event as Message).type === 'result'))
    hub!.handle({ type: 'stat', kind: 'thanks', way: 'github' })
    hub!.handle({ type: 'statistics' })
    const stats = find('statistics') as Message & { days: Message[]; achievements: Message[] }
    expect(stats).toMatchObject({ ide: 'Test IDE', project: { name: path.basename(project) } })
    expect(stats.days).toEqual([expect.objectContaining({ prompts: 1, turns: 1, sessions: 1 })])
    expect(stats.achievements.find((a) => a.id === 'slash')).toMatchObject({ tier: 1 })
    expect(stats.achievements.find((a) => a.id === 'thanks')).toMatchObject({ tier: 1 })

    hub!.dispose()
    hub = undefined
    const book = JSON.parse(fs.readFileSync(statsFile, 'utf8')) as { projects: Record<string, { days: Record<string, { turns: number }> }> }
    expect(Object.values(Object.values(book.projects)[0].days)[0].turns).toBe(1)
  })

  const replies = (sessionId = 't1'): string[] =>
    all('agent')
      .filter((m) => m.sessionId === sessionId && !m.replay && (m.event as Message).type === 'assistant')
      .map((m) => ((m.event as { message: { content: { text: string }[] } }).message.content[0].text))

  it('holds a queued message until the turn ends, then sends it', async () => {
    make().handle({ type: 'prompt', sessionId: 't1', id: 'p1', text: 'slow turn' })
    await waitFor(() => (find('status', (m) => m.state === 'running') ? true : undefined))
    hub!.handle({ type: 'queuePrompt', sessionId: 't1', id: 'q1', text: 'after', tokens: [{ value: 'after' }] })
    expect(find('queue')).toEqual({ type: 'queue', sessionId: 't1', items: [{ id: 'q1', text: 'after', images: 0, tokens: [{ value: 'after' }] }] })
    await waitFor(() => (replies().length === 2 ? true : undefined))
    expect(replies()).toEqual(['slow: slow turn', 'echo: after'])
    expect(all('queue').at(-1)).toEqual({ type: 'queue', sessionId: 't1', items: [] })
    expect(find('promptEcho', (m) => m.id === 'q1')).toMatchObject({ text: 'after', uuid: expect.stringMatching(/^[0-9a-f-]{36}$/) as string })
  })

  it('sends a queued message at once into a free tab', async () => {
    make().handle({ type: 'queuePrompt', sessionId: 't1', id: 'q1', text: 'now' })
    await waitFor(() => (replies().length === 1 ? true : undefined))
    expect(replies()).toEqual(['echo: now'])
  })

  it('makes a slash command typed mid-turn wait for the turn to end', async () => {
    make().handle({ type: 'prompt', sessionId: 't1', id: 'p1', text: 'slow turn' })
    hub!.handle({ type: 'prompt', sessionId: 't1', id: 'p2', text: '/compact' })
    expect(find('queue')).toMatchObject({ items: [{ id: 'p2', text: '/compact' }] })
    await waitFor(() => (replies().length === 2 ? true : undefined))
    expect(replies()[1]).toBe('echo: /compact')
  })

  it('hands a queued message back for editing, drops one, and reorders', async () => {
    make().handle({ type: 'prompt', sessionId: 't1', id: 'p1', text: 'slow turn' })
    for (const id of ['a', 'b', 'c']) hub!.handle({ type: 'queuePrompt', sessionId: 't1', id, text: id, quotes: ['q'] })
    hub!.handle({ type: 'takeQueued', sessionId: 't1', id: 'a' })
    expect(find('queuedTaken')).toEqual({ type: 'queuedTaken', sessionId: 't1', id: 'a', before: 'b', text: 'a', quotes: ['q'] })
    hub!.handle({ type: 'unqueuePrompt', sessionId: 't1', id: 'b' })
    hub!.handle({ type: 'queuePrompt', sessionId: 't1', id: 'd', text: 'd' })
    hub!.handle({ type: 'reorderQueue', sessionId: 't1', ids: ['d', 'c'] })
    expect((all('queue').at(-1) as { items: { id: string }[] }).items.map((i) => i.id)).toEqual(['d', 'c'])
    await waitFor(() => (replies().length === 3 ? true : undefined))
    expect(replies()).toEqual(['slow: slow turn', 'echo: d', 'echo: c'])
  })

  it('forgets the queue of a closed tab', () => {
    make().handle({ type: 'prompt', sessionId: 't1', id: 'p1', text: 'slow turn' })
    hub!.handle({ type: 'queuePrompt', sessionId: 't1', id: 'q1', text: 'later' })
    hub!.handle({ type: 'closeSession', sessionId: 't1' })
    hub!.handle({ type: 'queuePrompt', sessionId: 't2', id: 'q2', text: 'x' })
    expect(find('queue', (m) => m.sessionId === 't1' && (m.items as unknown[]).length === 0)).toBeUndefined()
  })

  it('runs a ! command in the project and answers with its output', async () => {
    make().handle({ type: 'bash', sessionId: 't1', id: 'b1', command: 'pwd; echo err >&2; exit 2' })
    const result = await waitFor(() => find('bashResult'), 20_000)
    expect(result).toMatchObject({ sessionId: 't1', id: 'b1', exitCode: 2, stderr: 'err\n' })
    expect(String(result.stdout).trim()).toBe(project)
  })

  it('asks a side question beside the conversation, with its thread', async () => {
    make().handle({
      type: 'sideQuestion',
      sessionId: 't1',
      id: 's1',
      question: 'why?',
      history: [{ question: 'a', response: 'b' }, { question: '', response: 'dropped' }],
    })
    expect(await waitFor(() => find('sideAnswer'))).toEqual({ type: 'sideAnswer', sessionId: 't1', id: 's1', outcome: 'answered', text: 'aside: why? (1 before)' })
    expect(find('sideProgress')).toEqual({ type: 'sideProgress', sessionId: 't1', id: 's1', status: 'started' })
    // Progress is ours to route, not the feed's.
    expect(find('agent', (m) => (m.event as Message).subtype === 'control_request_progress')).toBeUndefined()
  })

  it('says how a side question ended when it did not answer', async () => {
    make().handle({ type: 'sideQuestion', sessionId: 't1', id: 's1', question: 'synthetic one', history: [] })
    hub!.handle({ type: 'sideQuestion', sessionId: 't1', id: 's2', question: 'please refuse', history: [] })
    hub!.handle({ type: 'sideQuestion', sessionId: 't1', id: 's3', question: 'slow one', history: [] })
    await waitFor(() => (find('sideProgress', (m) => m.id === 's3') ? true : undefined))
    hub!.handle({ type: 'sideQuestionCancel', sessionId: 't1', id: 's3' })
    await waitFor(() => (all('sideAnswer').length === 3 ? true : undefined))
    expect(find('sideAnswer', (m) => m.id === 's1')).toMatchObject({ outcome: 'empty', text: 'aside: synthetic one (0 before)' })
    expect(find('sideAnswer', (m) => m.id === 's2')).toMatchObject({ outcome: 'failed', reason: 'refused', message: 'no thanks' })
    expect(find('sideAnswer', (m) => m.id === 's3')).toMatchObject({ outcome: 'cancelled' })
  })

  it('forks a conversation from a message: inherits up to it, then runs as a new one', async () => {
    const argsFile = path.join(home, 'args.jsonl')
    process.env.FAKE_CLAUDE_ARGS = argsFile
    const folder = path.join(home, 'projects', slugFor(project))
    const line = (uuid: string, parent: string | null, type: string, text: string): Message => ({
      parentUuid: parent, isSidechain: false, type, uuid, message: { role: type, content: text },
    })
    writeJsonl(path.join(folder, 'fake-session-1.jsonl'), [
      line('11111111-1111-4111-8111-111111111111', null, 'user', 'first'),
      line('22222222-2222-4222-8222-222222222222', '11111111-1111-4111-8111-111111111111', 'assistant', 'answer one'),
      line('33333333-3333-4333-8333-333333333333', '22222222-2222-4222-8222-222222222222', 'user', 'second'),
    ])
    try {
      make().handle({ type: 'prompt', sessionId: 't1', id: 'p1', text: 'hello' })
      await waitFor(() => find('conversation', (m) => m.sessionId === 't1'))
      hub!.handle({ type: 'newSession', sessionId: 'f1', kind: 'branch', title: 'Fork', parentId: 't1', before: '33333333-3333-4333-8333-333333333333', quote: 'q' })

      expect(all('sessions').at(-1)).toMatchObject({
        sessions: [{ id: 't1', kind: 'main', depth: 0 }, { id: 'f1', kind: 'branch', parentId: 't1', groupId: 't1', depth: 1, quote: 'q' }],
      })
      const replayed = all('agent').filter((m) => m.sessionId === 'f1').map((m) => m.event as Message)
      expect(replayed.map((e) => e.uuid ?? e.type)).toEqual(['11111111-1111-4111-8111-111111111111', '22222222-2222-4222-8222-222222222222', 'fork_seam'])
      expect(replayed.at(-1)).toEqual({ type: 'fork_seam', source: 'fake-session-1', title: '', cut: true })
      expect(find('replayFinished', (m) => m.sessionId === 'f1')).toBeDefined()

      hub!.handle({ type: 'prompt', sessionId: 'f1', id: 'p2', text: 'in the fork' })
      expect(await waitFor(() => find('conversation', (m) => m.sessionId === 'f1'))).toMatchObject({ conversationId: 'fake-fork-1' })
      const launches = fs.readFileSync(argsFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as string[])
      const fork = launches.find((args) => args.includes('--fork-session'))!
      expect(fork.slice(fork.indexOf('--resume'))).toEqual(['--resume', 'fake-session-1', '--fork-session', '--resume-session-at', '22222222-2222-4222-8222-222222222222'])
    } finally {
      delete process.env.FAKE_CLAUDE_ARGS
    }
  })

  it('says a fork carries the whole conversation when its message is not there', async () => {
    writeJsonl(path.join(home, 'projects', slugFor(project), 'fake-session-1.jsonl'), [
      { parentUuid: null, type: 'user', uuid: '11111111-1111-4111-8111-111111111111', message: { content: 'x' } },
    ])
    make().handle({ type: 'prompt', sessionId: 't1', id: 'p1', text: 'hello' })
    await waitFor(() => find('conversation', (m) => m.sessionId === 't1'))
    hub!.handle({ type: 'newSession', sessionId: 'f1', kind: 'branch', title: '', parentId: 't1', before: '99999999-9999-4999-8999-999999999999' })
    expect(find('error', (m) => m.sessionId === 'f1')).toEqual({ type: 'error', sessionId: 'f1', message: 'FORK_WHOLE' })
  })

  it('tells the page the model catalogue, the mode availability and the new-tab defaults when it opens', async () => {
    make().handle({ type: 'ready' })
    expect(await waitFor(() => find('models'))).toEqual({
      type: 'models',
      account: '',
      models: [
        { value: 'default', label: 'Default', description: 'Best', resolved: 'claude-x-5', fast: true },
        { value: 'haiku', label: 'Haiku', description: 'Fast', resolved: 'claude-haiku-5', disabled: true },
      ],
    })
    expect(await waitFor(() => find('modeAvailability'))).toEqual({ type: 'modeAvailability', bypassPermissions: true })
    expect(find('newTabDefaults')).toMatchObject({ mode: 'manual', model: '', effort: '' })
    expect(find('init')).toMatchObject({ settingSources: '' })
  })

  it('lists the project files for @, folders first marked, ignored folders left out', async () => {
    fs.mkdirSync(path.join(project, 'src', 'deep'), { recursive: true })
    fs.mkdirSync(path.join(project, 'node_modules', 'pkg'), { recursive: true })
    fs.mkdirSync(path.join(project, '.git'), { recursive: true })
    fs.writeFileSync(path.join(project, 'src', 'deep', 'a.ts'), '')
    fs.writeFileSync(path.join(project, '.gitignore'), '')
    fs.writeFileSync(path.join(project, 'node_modules', 'pkg', 'x.js'), '')
    make().handle({ type: 'ready' })
    expect(await waitFor(() => find('files'))).toEqual({ type: 'files', files: ['.gitignore', 'src/', 'src/deep/', 'src/deep/a.ts'] })
  })

  it('reports the context window after a turn, and keeps the last pick for new tabs', async () => {
    make().handle({ type: 'prompt', sessionId: 't1', id: 'p1', text: 'hello' })
    expect(await waitFor(() => find('context'))).toEqual({ type: 'context', sessionId: 't1', used: 1234, max: 200000 })
    hub!.handle({ type: 'setModel', sessionId: 't1', model: 'opus' })
    hub!.handle({ type: 'setEffort', sessionId: 't1', effort: 'high' })
    await waitFor(() => find('newTabDefaults', (m) => m.unpinnedModel === 'opus'))
    expect(all('newTabDefaults').at(-1)).toMatchObject({ unpinnedModel: 'opus', unpinnedEffort: 'high', startingModel: 'opus' })
  })

  it('switches fast mode for one conversation and starts it that way', async () => {
    const argsFile = path.join(home, 'args.jsonl')
    process.env.FAKE_CLAUDE_ARGS = argsFile
    try {
      make().handle({ type: 'setFastMode', sessionId: 't1', on: true })
      expect(find('fastMode')).toEqual({ type: 'fastMode', sessionId: 't1', on: true })
      hub!.handle({ type: 'prompt', sessionId: 't1', id: 'p1', text: 'hello' })
      await waitFor(() => find('agent', (m) => (m.event as Message).type === 'result'))
      const controls = fs.readFileSync(argsFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as unknown[]).filter((l) => l[0] === 'control')
      expect(controls).toContainEqual(['control', 'apply_flag_settings', { subtype: 'apply_flag_settings', settings: { fastMode: true } }])
      hub!.handle({ type: 'setFastMode', sessionId: 't1', on: false })
      await waitFor(() => (fs.readFileSync(argsFile, 'utf8').includes('"fastMode":false') ? true : undefined))
    } finally {
      delete process.env.FAKE_CLAUDE_ARGS
    }
  })

  it('starts conversations with the settings layers chosen for the project', async () => {
    const argsFile = path.join(home, 'args.jsonl')
    process.env.FAKE_CLAUDE_ARGS = argsFile
    fs.mkdirSync(path.join(project, '.claude'), { recursive: true })
    fs.writeFileSync(path.join(project, '.claude', 'settings.json'), JSON.stringify({ env: { ANTHROPIC_BASE_URL: 'http://x', OTHER: 'y' }, permissions: { defaultMode: 'plan' } }))
    let stored: { settingSources?: string } | undefined
    try {
      make({ projectStore: { get: () => stored, set: (value) => (stored = value) } }).handle({ type: 'askSettingSources' })
      expect(await waitFor(() => find('settingSources'))).toEqual({ type: 'settingSources', value: '', repository: ['ANTHROPIC_BASE_URL'], supported: true })
      expect(find('newTabDefaults')).toBeUndefined()
      hub!.handle({ type: 'setSettingSources', value: 'user' })
      expect(stored).toEqual({ settingSources: 'user' })
      // The project's defaultMode is no longer read.
      expect(all('newTabDefaults').at(-1)).toMatchObject({ mode: 'manual' })
      hub!.handle({ type: 'setSettingSources', value: 'nonsense --evil' })
      expect(stored).toEqual({ settingSources: '' })
      expect(all('newTabDefaults').at(-1)).toMatchObject({ mode: 'plan' })

      hub!.handle({ type: 'setSettingSources', value: 'user,project' })
      await waitFor(() => find('modeAvailability'))
      hub!.handle({ type: 'prompt', sessionId: 't1', id: 'p1', text: 'hello' })
      await waitFor(() => find('agent', (m) => (m.event as Message).type === 'result'))
      const launch = fs.readFileSync(argsFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as string[]).find((a) => a.includes('--print'))!
      expect(launch.slice(launch.indexOf('--setting-sources'), launch.indexOf('--setting-sources') + 2)).toEqual(['--setting-sources', 'user,project'])
      expect(launch).toContain('--allow-dangerously-skip-permissions')
    } finally {
      delete process.env.FAKE_CLAUDE_ARGS
    }
  })

  it('asks for prompt suggestions and passes them on, unless turned off in the settings', async () => {
    const argsFile = path.join(home, 'args.jsonl')
    process.env.FAKE_CLAUDE_ARGS = argsFile
    const launches = () => fs.readFileSync(argsFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as string[]).filter((a) => a.includes('--print') && !a.includes('--safe-mode'))
    try {
      make().handle({ type: 'ready' })
      await waitFor(() => find('modeAvailability'))
      hub!.handle({ type: 'prompt', sessionId: 't1', id: 'p1', text: 'hello' })
      expect(await waitFor(() => find('agent', (m) => (m.event as Message).type === 'prompt_suggestion'))).toMatchObject({
        sessionId: 't1', event: { type: 'prompt_suggestion', suggestion: 'after hello' },
      })
      const first = launches()[0]
      expect(first.slice(first.indexOf('--prompt-suggestions'), first.indexOf('--prompt-suggestions') + 2)).toEqual(['--prompt-suggestions', 'true'])

      fs.writeFileSync(path.join(home, 'settings.json'), JSON.stringify({ promptSuggestionEnabled: false }))
      hub!.handle({ type: 'prompt', sessionId: 't2', id: 'p2', text: 'again' })
      await waitFor(() => find('agent', (m) => m.sessionId === 't2' && (m.event as Message).type === 'result'))
      expect(launches().at(-1)).not.toContain('--prompt-suggestions')
    } finally {
      delete process.env.FAKE_CLAUDE_ARGS
    }
  })

  it('waits for the flags before the first launch, and reads them again for a new executable', async () => {
    const argsFile = path.join(home, 'args.jsonl')
    process.env.FAKE_CLAUDE_ARGS = argsFile
    const launches = () => fs.readFileSync(argsFile, 'utf8').trim().split('\n').map((l) => JSON.parse(l) as string[]).filter((a) => a.includes('--print') && !a.includes('--safe-mode'))
    try {
      make().handle({ type: 'ready' })
      hub!.handle({ type: 'prompt', sessionId: 't1', id: 'p1', text: 'hello' })
      await waitFor(() => find('agent', (m) => m.sessionId === 't1' && (m.event as Message).type === 'result'))
      expect(launches()[0]).toContain('--prompt-suggestions')

      fs.rmSync(argsFile)
      posted = []
      make({ executable: path.join(home, 'no-claude-here'), editor: editorStub() }).handle({ type: 'ready' })
      await waitFor(() => find('modeAvailability'))
      hub!.handle({ type: 'setExecutablePath', path: fakeClaude() })
      await waitFor(() => find('modeAvailability', (m) => m.bypassPermissions === true))
      hub!.handle({ type: 'prompt', sessionId: 't2', id: 'p2', text: 'again' })
      await waitFor(() => find('agent', (m) => m.sessionId === 't2' && (m.event as Message).type === 'result'))
      expect(launches().at(-1)).toContain('--prompt-suggestions')
    } finally {
      delete process.env.FAKE_CLAUDE_ARGS
    }
  })

  const editorStub = (calls: { opened: string[]; notices: string[] } = { opened: [], notices: [] }) => ({
    isDark: () => true, language: () => 'en', monoFamily: () => '', snapshot: () => undefined,
    runInTerminal: () => Promise.resolve(), setExecutablePath: () => Promise.resolve(), trash: () => Promise.resolve(),
    saveAll: () => Promise.resolve(), openFile: (file: string) => calls.opened.push(file), openExternal: () => {},
    clipboardWrite: () => {}, isAway: () => false, playSound: () => {},
    clipboardRead: () => Promise.resolve('copied text'),
    notify: (text: string) => calls.notices.push(text),
  })

  it('opens a link at its place, finds the line it does not carry, and says when the file is gone', () => {
    fs.mkdirSync(path.join(project, 'src'), { recursive: true })
    fs.writeFileSync(path.join(project, 'src', 'a.ts'), 'one\ntwo\n  const added = 1\n')
    const opened: unknown[][] = []
    make({ editor: { ...editorStub(), openFile: (...args: unknown[]) => void opened.push(args) } })
    const full = path.join(project, 'src', 'a.ts')

    hub!.handle({ type: 'openFile', path: 'src/a.ts', line: 2, column: 3, endLine: 3, endColumn: 4 })
    hub!.handle({ type: 'openFile', path: full, find: 'const added = 1' })
    hub!.handle({ type: 'openFile', path: 'src/a.ts', find: 'not in the file' })
    expect(opened).toEqual([
      [full, 2, 3, 3, 4],
      [full, 3, undefined, undefined, undefined],
      [full, undefined, undefined, undefined, undefined],
    ])

    hub!.handle({ type: 'openFile', path: 'src/gone.ts', line: 4 })
    expect(opened).toHaveLength(3)
    expect(find('fileMissing')).toEqual({ type: 'fileMissing', path: 'src/gone.ts' })
  })

  it('previews and rewinds a conversation, code and queue included', async () => {
    const saved = process.env.CLAUDE_CONFIG_DIR
    make().handle({ type: 'prompt', sessionId: 't1', id: 'p1', text: 'first' })
    await waitFor(() => find('agent', (m) => (m.event as Message).type === 'result'))
    const first = find('promptEcho', (m) => m.id === 'p1')!.uuid as string
    hub!.handle({ type: 'prompt', sessionId: 't1', id: 'p2', text: 'very slow turn' })
    hub!.handle({ type: 'queuePrompt', sessionId: 't1', id: 'q1', text: 'about the slow turn' })
    expect(saved).toBe(process.env.CLAUDE_CONFIG_DIR)

    hub!.handle({ type: 'rewindPreview', sessionId: 't1', uuid: first })
    expect(await waitFor(() => find('rewindPreview'))).toEqual({
      type: 'rewindPreview', sessionId: 't1', uuid: first,
      code: { state: 'ready', files: ['src/a.ts', '/elsewhere/b.ts'], count: 2, insertions: 3, deletions: 1 },
    })

    hub!.handle({ type: 'rewind', sessionId: 't1', uuid: first, conversation: true, files: true })
    expect(await waitFor(() => find('rewindOutcome'))).toEqual({
      type: 'rewindOutcome', sessionId: 't1', uuid: first, ok: true, conversation: true, prefill: 'first', files: 'restored',
    })
    expect(find('rewound')).toEqual({ type: 'rewound', sessionId: 't1', uuid: first })
    // The queued message was about the dropped turn: it went with it, and the stopped turn is over.
    expect(all('queue').at(-1)).toEqual({ type: 'queue', sessionId: 't1', items: [] })
    expect(all('status').at(-1)).toMatchObject({ state: 'idle' })
    expect(replies()).not.toContain('echo: about the slow turn')
  })

  it('says why a rewind did not happen', async () => {
    make().handle({ type: 'prompt', sessionId: 't1', id: 'p1', text: 'first' })
    await waitFor(() => find('agent', (m) => (m.event as Message).type === 'result'))
    hub!.handle({ type: 'rewind', sessionId: 't1', uuid: '99999999-9999-4999-8999-999999999999', conversation: true, files: false })
    expect(await waitFor(() => find('rewindOutcome'))).toMatchObject({ ok: false, reason: 'gone', detail: 'no such message' })
    hub!.handle({ type: 'rewind', sessionId: 't1', uuid: 'not-a-uuid', conversation: true, files: false })
    expect(all('rewindOutcome')).toHaveLength(1)
  })

  it('reports the code part off when checkpoints are turned off', async () => {
    fs.writeFileSync(path.join(home, '.claude.json'), JSON.stringify({ fileCheckpointingEnabled: false }))
    make().handle({ type: 'prompt', sessionId: 't1', id: 'p1', text: 'first' })
    await waitFor(() => find('agent', (m) => (m.event as Message).type === 'result'))
    const first = find('promptEcho')!.uuid as string
    hub!.handle({ type: 'rewindPreview', sessionId: 't1', uuid: first })
    expect(find('rewindPreview')).toMatchObject({ code: { state: 'off' } })
    hub!.handle({ type: 'rewind', sessionId: 't1', uuid: first, conversation: true, files: true })
    expect(await waitFor(() => find('rewindOutcome'))).toMatchObject({ ok: false, reason: 'code', detail: 'off' })
  })

  it('puts a turn\'s changes back in a file, and brings them back', async () => {
    const file = path.join(project, 'f.txt')
    fs.writeFileSync(file, 'a\nB\nc\n')
    const files = [{ path: 'f.txt', edits: [{ kind: 'patch', hunks: [{ oldStart: 1, newStart: 1, lines: [' a', '-b', '+B', ' c'] }] }] }]
    make({ editor: editorStub() }).handle({ type: 'revertChanges', sessionId: 't1', id: 'list-1', files })
    expect(await waitFor(() => find('changesReverted'))).toEqual({ type: 'changesReverted', sessionId: 't1', id: 'list-1', files: [{ path: 'f.txt', outcome: 'reverted' }] })
    expect(fs.readFileSync(file, 'utf8')).toBe('a\nb\nc\n')
    hub!.handle({ type: 'revertChanges', sessionId: 't1', id: 'list-1', files, restore: true })
    await waitFor(() => (all('changesReverted').length === 2 ? true : undefined))
    expect(all('changesReverted')[1]).toMatchObject({ restore: true, files: [{ outcome: 'restored' }] })
    expect(fs.readFileSync(file, 'utf8')).toBe('a\nB\nc\n')
  })

  it('opens a diff of a turn\'s changes against the file, or says why not', () => {
    const file = path.join(project, 'f.txt')
    fs.writeFileSync(file, 'a\nB\nc\n')
    const edits = [{ kind: 'patch', hunks: [{ oldStart: 1, newStart: 1, lines: [' a', '-b', '+B', ' c'] }] }]
    const diffs: [string, string, boolean][] = []
    const calls = { opened: [] as string[], notices: [] as string[] }
    make({ editor: { ...editorStub(calls), openDiff: (target, before, exists) => diffs.push([target, before, exists]) } })
    hub!.handle({ type: 'openDiff', path: 'f.txt', edits })
    expect(diffs).toEqual([[file, 'a\nb\nc\n', true]])

    fs.writeFileSync(file, 'other\n')
    hub!.handle({ type: 'openDiff', path: 'f.txt', edits })
    expect(calls.opened).toEqual([file])
    hub!.handle({ type: 'openDiff', path: 'none.txt', edits })
    hub!.handle({ type: 'openDiff', path: 'f.txt', edits: [{ kind: 'patch' }] })
    expect(calls.notices).toEqual(["f.txt no longer holds this turn's lines: opened as it is now", 'none.txt is gone'])
    expect(diffs).toHaveLength(1)
  })

  it('reorders groups and the tabs inside a group', () => {
    make()
    for (const id of ['a', 'b', 'c']) hub!.handle({ type: 'newSession', sessionId: id, kind: 'main', title: id })
    hub!.handle({ type: 'newSession', sessionId: 'a1', kind: 'branch', title: 'a1', parentId: 'a' })
    hub!.handle({ type: 'newSession', sessionId: 'a2', kind: 'branch', title: 'a2', parentId: 'a' })
    const order = (): string[] => (all('sessions').at(-1) as { sessions: { id: string }[] }).sessions.map((t) => t.id)
    hub!.handle({ type: 'reorderGroups', groupId: 'a', beforeGroupId: 'c' })
    expect(order()).toEqual(['b', 'a', 'a1', 'a2', 'c'])
    hub!.handle({ type: 'reorderGroups', groupId: 'b' })
    expect(order()).toEqual(['a', 'a1', 'a2', 'c', 'b'])
    hub!.handle({ type: 'reorderTabs', sessionId: 'a2', beforeSessionId: 'a1' })
    expect(order()).toEqual(['a', 'a2', 'a1', 'c', 'b'])
    hub!.handle({ type: 'reorderTabs', sessionId: 'a2' })
    expect(order()).toEqual(['a', 'a1', 'a2', 'c', 'b'])
  })

  it('keeps a closed conversation to open again, draft and all', async () => {
    let saved: SavedTabs | undefined
    make({ tabStore: { get: () => saved, set: (value) => (saved = value) } }).handle({ type: 'prompt', sessionId: 't1', id: 'p1', text: 'hello' })
    await waitFor(() => find('agent', (m) => (m.event as Message).type === 'result'))
    hub!.handle({ type: 'renameSession', sessionId: 't1', title: 'Hello' })
    hub!.handle({ type: 'saveDraft', sessionId: 't1', draft: { tokens: [{ value: 'half' }] } })
    hub!.handle({ type: 'newSession', sessionId: 'empty', kind: 'main', title: '' })
    hub!.handle({ type: 'closeSession', sessionId: 'empty' })
    hub!.handle({ type: 'closeSession', sessionId: 't1' })
    expect(all('closedTabs').at(-1)).toEqual({
      type: 'closedTabs',
      tabs: [{ key: 'chat:fake-session-1', title: 'Hello', closedAt: expect.any(Number) as number, kind: 'chat', conversationId: 'fake-session-1' }],
    })
    expect(saved?.closed).toHaveLength(1)

    hub!.handle({ type: 'panelTabClosed', id: 'stats', title: 'Statistics', place: { at: 1, among: [] } })
    hub!.handle({ type: 'reopenTab', open: [] })
    expect(find('tabReopened')).toEqual({ type: 'tabReopened', panel: 'stats', place: { at: 1, among: [] } })
    hub!.handle({ type: 'reopenTab', open: [] })
    expect(all('tabReopened').at(-1)).toEqual({ type: 'tabReopened', sessionId: 't1' })
    expect(all('sessions').at(-1)).toMatchObject({ sessions: [{ id: 't1', title: 'Hello' }] })
    expect(all('drafts').at(-1)).toEqual({ type: 'drafts', drafts: { t1: { tokens: [{ value: 'half' }] } } })
    expect(find('conversation', (m) => m.sessionId === 't1' && m.conversationId === 'fake-session-1')).toBeDefined()
    expect(all('closedTabs').at(-1)).toEqual({ type: 'closedTabs', tabs: [] })
  })

  it('reads the clipboard, keeps pasted files, previews and opens pictures', async () => {
    const calls = { opened: [] as string[], notices: [] as string[] }
    const picturesDir = path.join(home, 'pasted')
    make({ editor: editorStub(calls), picturesDir }).handle({ type: 'clipboardRead', id: 'c1' })
    expect(await waitFor(() => find('clipboard'))).toEqual({ type: 'clipboard', id: 'c1', text: 'copied text', html: '', image: '' })

    hub!.handle({ type: 'savePastedFile', id: 'p1', name: 'shot.png', mediaType: 'image/png', data: 'iVBORw0KGgo=' })
    expect(find('pastedFile')).toEqual({ type: 'pastedFile', id: 'p1', path: path.join(picturesDir, 'shot.png') })

    hub!.handle({ type: 'previewImage', id: 'v1', place: { kind: 'file', path: path.join(picturesDir, 'shot.png') } })
    expect(find('imagePreview')).toEqual({ type: 'imagePreview', id: 'v1', data: 'data:image/png;base64,iVBORw0KGgo=' })
    hub!.handle({ type: 'prompt', sessionId: 't1', id: 'x', text: 'slow turn' })
    hub!.handle({ type: 'queuePrompt', sessionId: 't1', id: 'q1', text: 'look', images: [{ mediaType: 'image/gif', data: 'R0lG' }] })
    hub!.handle({ type: 'previewImage', id: 'v2', place: { kind: 'queued', sessionId: 't1', id: 'q1', image: 0 } })
    expect(find('imagePreview', (m) => m.id === 'v2')).toMatchObject({ data: 'data:image/gif;base64,R0lG' })
    hub!.handle({ type: 'previewImage', id: 'v3', place: { kind: 'file', path: 'missing.png' } })
    expect(find('imagePreview', (m) => m.id === 'v3')).toMatchObject({ data: '' })

    hub!.handle({ type: 'openPicture', id: 'o1', place: { kind: 'bytes', data: 'data:image/png;base64,iVBORw0KGgo=' } })
    expect(calls.opened[0]).toMatch(/pasted\/picture-[0-9a-f]{16}\.png$/)
    hub!.handle({ type: 'openPicture', id: 'o2', place: { kind: 'said', sessionId: 't1', uuid: 'nope', image: 0 } })
    expect(find('pictureUnopened')).toEqual({ type: 'pictureUnopened', id: 'o2' })
  })

  it('opens only web links in the browser', () => {
    const opened: string[] = []
    make({ editor: { ...editorStub(), openExternal: (url: string) => opened.push(url) } })
    for (const url of ['https://example.com/a?b=c', 'http://localhost:8080/cb', 'file:///etc/passwd', 'javascript:alert(1)', 'vscode://settings', '']) {
      hub!.handle({ type: 'openExternal', url })
    }
    expect(opened).toEqual(['https://example.com/a?b=c', 'http://localhost:8080/cb'])
  })

  it('lists the MCP servers of the conversation, and only out of a live process when asked so', async () => {
    make().handle({ type: 'mcpList', sessionId: 't1', ifRunning: true })
    await new Promise((resolve) => setTimeout(resolve, 100))
    expect(find('mcpServers')).toBeUndefined()
    hub!.handle({ type: 'mcpList', sessionId: 't1' })
    expect(await waitFor(() => find('mcpServers'))).toEqual({
      type: 'mcpServers',
      servers: [
        { name: 'files', status: 'connected', scope: 'project', transport: 'stdio', command: 'npx files-server --root .', error: '' },
        { name: 'docs', status: 'needs-auth', scope: 'user', transport: 'http', command: 'https://docs.example/mcp', error: 'Sign in' },
      ],
    })
  })

  it('reconnects and signs in to a server, and edits the list through the CLI', async () => {
    const opened: string[] = []
    make({ editor: { ...editorStub(), openExternal: (url: string) => opened.push(url) } }).handle({ type: 'mcpReconnect', sessionId: 't1', name: 'files' })
    expect(await waitFor(() => find('mcpActionResult'))).toEqual({ type: 'mcpActionResult', ok: true, message: 'CODESIDE|mcpReconnecting|files' })
    hub!.handle({ type: 'mcpAuthenticate', sessionId: 't1', name: 'docs' })
    await waitFor(() => (opened.length ? true : undefined))
    expect(opened).toEqual(['https://docs.example/oauth'])
    posted = []
    hub!.handle({ type: 'mcpAdd', sessionId: 't1', name: 'new', command: 'npx new-server', transport: 'stdio' })
    expect(await waitFor(() => find('mcpActionResult'))).toEqual({ type: 'mcpActionResult', ok: true, message: 'Added MCP server new' })
    posted = []
    hub!.handle({ type: 'mcpRemove', sessionId: 't1', name: 'broken' })
    expect(await waitFor(() => find('mcpActionResult'))).toEqual({ type: 'mcpActionResult', ok: false, message: 'No such server: broken' })
  })

  it('shows Claude Code\'s own settings and changes one through the CLI', async () => {
    make().handle({ type: 'askClaudeConfig' })
    expect(find('claudeConfig')).toEqual({ type: 'claudeConfig', settings: [], loading: true })
    const ready = await waitFor(() => find('claudeConfig', (m) => (m.settings as unknown[]).length > 0))
    expect((ready.settings as { key: string }[]).map((s) => s.key)).toEqual(['autoCompact', 'language', 'editor', 'brandNew'])
    posted = []
    hub!.handle({ type: 'setClaudeConfig', key: 'autoCompact', value: 'false' })
    const changed = await waitFor(() => find('claudeConfig'))
    expect(changed.outcome).toEqual({ key: 'autoCompact', ok: true, message: 'Set autoCompact to false' })
    expect((changed.settings as { key: string; value?: string }[]).find((s) => s.key === 'autoCompact')?.value).toBe('false')
    posted = []
    hub!.handle({ type: 'setClaudeConfig', key: 'autoCompact', value: 'rm -rf' })
    expect(find('claudeConfig')).toMatchObject({ outcome: { key: 'autoCompact', ok: false } })
  })

  it('answers /status, rewrites a draft, stops a task and shows a workflow agent', async () => {
    make().handle({ type: 'sessionInfo', sessionId: 't1' })
    expect(find('sessionInfo')).toEqual({ type: 'sessionInfo', sessionId: 't1' })
    hub!.handle({ type: 'setImproveInstructions', text: 'Be brief.' })
    hub!.handle({ type: 'improvePrompt', sessionId: 't1', id: 'i1', draft: 'make it work', attachments: [] })
    expect(await waitFor(() => find('promptImproved'))).toEqual({ type: 'promptImproved', sessionId: 't1', id: 'i1', text: 'Improved: make it work (bare)' })
    hub!.handle({ type: 'improvePrompt', sessionId: 't1', id: 'i2', draft: '  ', attachments: [] })
    expect(await waitFor(() => find('promptImproved', (m) => m.id === 'i2'))).toMatchObject({ error: 'CODESIDE|improveEmpty' })

    hub!.handle({ type: 'prompt', sessionId: 't1', id: 'p1', text: 'hello' })
    await waitFor(() => find('conversation'))
    hub!.handle({ type: 'stopTask', sessionId: 't1', taskId: 'gone' })
    expect(await waitFor(() => find('error'))).toEqual({ type: 'error', sessionId: 't1', message: 'CODESIDE|stopTaskFailed|not there' })

    const run = path.join(home, 'projects', slugFor(project), 'fake-session-1', 'subagents', 'workflows', 'run-1')
    writeJsonl(path.join(run, 'agent-a7.jsonl'), [{ type: 'user', message: { content: 'errand' } }])
    hub!.handle({ type: 'agentTranscript', sessionId: 't1', agentId: 'a7' })
    expect(find('agentTranscript')).toMatchObject({ agentId: 'a7', found: true, prompt: 'errand' })
    hub!.handle({ type: 'agentTranscript', sessionId: 't1', agentId: '../x' })
    expect(find('agentTranscript', (m) => m.agentId === '../x')).toMatchObject({ found: false })
    expect(find('init')).toBeUndefined()
  })

  it('passes a panel key to the page and draws the keys it has', async () => {
    make({ panelKeys: { newTab: ['ctrl+t'] } }).handle({ type: 'ready' })
    await waitFor(() => find('init'))
    expect(find('panelKeys')).toMatchObject({ keys: { newTab: [[{ text: 'Ctrl' }, { text: 'T' }]] } })
    expect(find('init')).toMatchObject({ improve: { instructions: '', builtIn: expect.stringContaining('Rewrite the draft') as string } })
    hub!.panelKey('nextTab')
    expect(find('panelKey')).toEqual({ type: 'panelKey', command: 'nextTab' })
  })

  it('logs what it does not handle yet', () => {
    make().handle({ type: 'somethingNew', x: 1 })
    expect(logged).toEqual(['not handled yet: {"type":"somethingNew","x":1}'])
  })
})
