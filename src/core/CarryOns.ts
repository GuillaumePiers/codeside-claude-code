/**
 * The work that stopped for a reason that is nobody's, and that the panel says "carry on" into by itself.
 * Ported from CarryOns.kt, CarryOnWords.kt and ClaudeRateLimit.kt.
 *
 * Three roads in: a turn stopped so its tab could move to another account (the agent sees only
 * "[Request interrupted by user]" and waits), a turn a usage limit refused (carried on once the window
 * resets), and a process replaced while background agents worked (they died with it, and the agent would
 * wait for their reports for ever). The words travel inside `<panel-carry-on reason="...">`, which is what
 * the feed, the search and the tab's title recognise them by.
 */

export type CarryOnReason = 'accountSwitch' | 'limit' | 'restart'

export interface Owed {
  reason: CarryOnReason
  /** Not before this moment (epoch ms); absent means as soon as the tab is free. */
  notBefore?: number
  /** The limit did not say when it resets, so the moment is a try. */
  guess?: boolean
  /** Background agents were lost on the way as well. */
  helpersLost?: boolean
  /** The conversation moved to another account since the limit stopped it. */
  moved?: boolean
  /** How many carry-ons in a row a limit has refused. */
  tries?: number
  /** "Don't carry on": the limit's wait stays (the queue still waits for the reset), the words go. */
  silent?: boolean
}

/** A limit's wait longer than this is not waited: days later the tab is old work. */
export const LIMIT_WAIT_MS = 6 * 60 * 60_000
/** Three carry-ons in a row refused by a limit, and the tab is left to the person. */
export const LIMIT_TRIES = 3
/** The server's clock: a question a little early is refused again. */
export const RESET_SLACK_MS = 30_000
/** When the limit does not say when it resets. */
export const UNKNOWN_RESET_MS = 15 * 60_000
export const MIN_WAIT_MS = 60_000
/** Background agents not heard from for this long are not waited for: their count may be stuck. */
export const HELPERS_QUIET_MS = 30 * 60_000

export const isDue = (owed: Owed, now: number): boolean => owed.notBefore === undefined || owed.notBefore <= now

/** How a new reason lands on one already owed (see CarryOns.merged). */
export const merged = (old: Owed, next: Owed): Owed => {
  if (next.reason === 'accountSwitch') return next
  if (old.reason === 'accountSwitch') return old
  if (next.reason === 'restart') return { ...old, helpersLost: true }
  return { ...next, helpersLost: Boolean(next.helpersLost || old.helpersLost), silent: Boolean(next.silent || (old.silent && old.reason === 'limit')) }
}

/** The wait under a limit that refused a turn, or undefined when it is not worth waiting. */
export const limitWait = (now: number, resetsAt: number | undefined, previous: Owed | undefined): Owed | undefined => {
  if (resetsAt !== undefined && resetsAt - now > LIMIT_WAIT_MS) return undefined
  const tries = previous?.reason === 'limit' ? (previous.tries ?? 0) + 1 : 0
  if (tries >= LIMIT_TRIES) return undefined
  const retryAt = Math.max(resetsAt ?? now + UNKNOWN_RESET_MS, now + MIN_WAIT_MS)
  return { reason: 'limit', notBefore: retryAt + RESET_SLACK_MS, ...(resetsAt === undefined ? { guess: true } : {}), tries }
}

/** What happens to a limit's wait when the tab moves to another account: it goes on at once there. */
export const limitAcross = (owed: Owed): Owed => ({ ...owed, moved: true, guess: false, notBefore: undefined })

/** Whether lost background agents are worth carrying on for. */
export const helpersAtWork = (pending: number, lastHeard: number, now: number): boolean =>
  pending > 0 && lastHeard > 0 && now - lastHeard < HELPERS_QUIET_MS

/** The tabs' carry-ons, and the last one each said - what counts a limit's refusals in a row. */
export class CarryOns {
  private readonly owed = new Map<string, Owed>()
  private readonly said = new Map<string, Owed>()

  constructor(private readonly onChange: (sessionId: string) => void = () => {}) {}

  of(sessionId: string): Owed | undefined {
    return this.owed.get(sessionId)
  }

  owe(sessionId: string, next: Owed): void {
    const old = this.owed.get(sessionId)
    this.owed.set(sessionId, old ? merged(old, next) : next)
    this.onChange(sessionId)
  }

  set(sessionId: string, next: Owed): void {
    this.owed.set(sessionId, next)
    this.onChange(sessionId)
  }

  /** Somebody spoke into the tab, rewound it or closed it: nothing is owed any more. */
  drop(sessionId: string): void {
    this.said.delete(sessionId)
    if (this.owed.delete(sessionId)) this.onChange(sessionId)
  }

  /** "Don't carry on", or Stop: the words go; a limit's wait stays, silent. */
  cancel(sessionId: string): void {
    this.said.delete(sessionId)
    const now = this.owed.get(sessionId)
    if (now?.reason === 'limit') this.owed.set(sessionId, { ...now, silent: true })
    else this.owed.delete(sessionId)
    this.onChange(sessionId)
  }

  /** The carry-on due now, taken out of the book. */
  take(sessionId: string, now: number): Owed | undefined {
    const due = this.owed.get(sessionId)
    if (!due || !isDue(due, now)) return undefined
    this.owed.delete(sessionId)
    if (!due.silent) this.said.set(sessionId, due)
    this.onChange(sessionId)
    return due
  }

  /** A turn went through: a limit's refusals in a row start counting again. */
  answered(sessionId: string): void {
    this.said.delete(sessionId)
  }

  lastSaid(sessionId: string): Owed | undefined {
    return this.said.get(sessionId)
  }

  due(now: number): string[] {
    return [...this.owed.entries()].filter(([, owed]) => isDue(owed, now)).map(([id]) => id)
  }

  nextAt(): number | undefined {
    const times = [...this.owed.values()].map((owed) => owed.notBefore).filter((at): at is number => at !== undefined)
    return times.length > 0 ? Math.min(...times) : undefined
  }
}

// --- The words ---------------------------------------------------------------------------------------------

export const CARRY_ON_TAG = 'panel-carry-on'

const AFTER_ACCOUNT_SWITCH: Record<string, string> = {
  "en": "The interruption above was an automatic switch to another account, not a request to stop. Carry on from where you stopped. Anything you had running in the background did not survive the switch: start again whatever you still need.",
  "zh-Hans": "上面的中断是自动切换到另一个账号造成的，不是让你停下。请从停下的地方继续。后台运行的任务没能撑过这次切换，仍然需要的请重新启动。",
  "ru": "Прерывание выше - это автоматическое переключение на другой аккаунт, а не просьба остановиться. Продолжай с того места, где остановился. Всё, что работало в фоне, переключение не пережило: запусти заново то, что ещё нужно.",
  "uk": "Переривання вище - це автоматичне перемикання на інший акаунт, а не прохання зупинитися. Продовжуй з того місця, де зупинився. Усе, що працювало у фоні, перемикання не пережило: запусти знову те, що ще потрібно.",
  "es": "La interrupción de arriba fue un cambio automático a otra cuenta, no una petición de parar. Sigue desde donde lo dejaste. Lo que tenías en segundo plano no sobrevivió al cambio: vuelve a lanzar lo que todavía necesites.",
  "pt-BR": "A interrupção acima foi uma troca automática para outra conta, não um pedido para parar. Continue de onde parou. O que estava rodando em segundo plano não sobreviveu à troca: inicie de novo o que ainda precisar.",
  "de": "Die Unterbrechung oben war ein automatischer Wechsel zu einem anderen Konto, keine Bitte aufzuhören. Mach dort weiter, wo du aufgehört hast. Was im Hintergrund lief, hat den Wechsel nicht überstanden: Starte neu, was du noch brauchst.",
  "fr": "L'interruption ci-dessus était un passage automatique à un autre compte, pas une demande d'arrêt. Reprends là où tu t'es arrêté. Ce qui tournait en arrière-plan n'a pas survécu au changement : relance ce dont tu as encore besoin.",
  "ja": "上の中断は別のアカウントへの自動切り替えによるもので、停止の指示ではありません。止まったところから続けてください。バックグラウンドで動いていたものは切り替えで止まったので、まだ必要なものは起動し直してください。",
  "ko": "위의 중단은 다른 계정으로 자동 전환되면서 생긴 것이며, 멈추라는 요청이 아닙니다. 멈춘 곳에서 이어서 진행해 주세요. 백그라운드에서 돌던 작업은 전환을 견디지 못했으니, 아직 필요한 것은 다시 시작해 주세요.",
}

const AFTER_RESTART: Record<string, string> = {
  "en": "Claude Code was restarted under this conversation, and the agents you had working in the background did not survive it. Start again whatever you still need of them, and carry on.",
  "zh-Hans": "Claude Code 在这个对话下重启了，你放在后台运行的代理没能撑过这次重启。请重新启动仍然需要的代理，然后继续。",
  "ru": "Claude Code перезапустили под этим разговором, и агенты, которых ты запустил в фоне, этого не пережили. Запусти заново тех, кто ещё нужен, и продолжай.",
  "uk": "Claude Code перезапустили під цією розмовою, і агенти, яких ти запустив у фоні, цього не пережили. Запусти знову тих, хто ще потрібен, і продовжуй.",
  "es": "Claude Code se reinició bajo esta conversación, y los agentes que tenías trabajando en segundo plano no lo sobrevivieron. Vuelve a lanzar los que todavía necesites y sigue.",
  "pt-BR": "O Claude Code foi reiniciado por baixo desta conversa, e os agentes que você tinha rodando em segundo plano não sobreviveram. Inicie de novo os que ainda precisar e continue.",
  "de": "Claude Code wurde unter diesem Gespräch neu gestartet, und die Agenten, die du im Hintergrund laufen hattest, haben das nicht überstanden. Starte neu, welche du noch brauchst, und mach weiter.",
  "fr": "Claude Code a été redémarré sous cette conversation, et les agents que tu faisais tourner en arrière-plan n'y ont pas survécu. Relance ceux dont tu as encore besoin, puis reprends.",
  "ja": "この会話の下で Claude Code が再起動され、バックグラウンドで動かしていたエージェントは止まりました。まだ必要なものを起動し直して、続けてください。",
  "ko": "이 대화 아래에서 Claude Code가 다시 시작되어, 백그라운드에서 돌리던 에이전트들이 멈췄습니다. 아직 필요한 것은 다시 시작하고 이어서 진행해 주세요.",
}

const HELPERS_LOST: Record<string, string> = {
  "en": "Anything you had running in the background did not survive a restart of Claude Code: start again whatever you still need.",
  "zh-Hans": "后台运行的任务没能撑过 Claude Code 的重启，仍然需要的请重新启动。",
  "ru": "Всё, что работало в фоне, не пережило перезапуск Claude Code: запусти заново то, что ещё нужно.",
  "uk": "Усе, що працювало у фоні, не пережило перезапуск Claude Code: запусти знову те, що ще потрібно.",
  "es": "Lo que tenías en segundo plano no sobrevivió a un reinicio de Claude Code: vuelve a lanzar lo que todavía necesites.",
  "pt-BR": "O que estava rodando em segundo plano não sobreviveu a um reinício do Claude Code: inicie de novo o que ainda precisar.",
  "de": "Was im Hintergrund lief, hat einen Neustart von Claude Code nicht überstanden: Starte neu, was du noch brauchst.",
  "fr": "Ce qui tournait en arrière-plan n'a pas survécu à un redémarrage de Claude Code : relance ce dont tu as encore besoin.",
  "ja": "バックグラウンドで動いていたものは Claude Code の再起動で止まったので、まだ必要なものは起動し直してください。",
  "ko": "백그라운드에서 돌던 작업은 Claude Code 재시작을 견디지 못했으니, 아직 필요한 것은 다시 시작해 주세요.",
}

const AFTER_LIMIT: Record<string, { moved: string; reset: string }> = {
  "en": { moved: "The usage limit stopped you, and this conversation has since moved to another account. Carry on from where you stopped.", reset: "The usage limit that stopped you has reset. Carry on from where you stopped." },
  "zh-Hans": { moved: "你因用量上限停下了，此后这个对话已经换到另一个账号。请从停下的地方继续。", reset: "让你停下的用量上限已经重置。请从停下的地方继续。" },
  "ru": { moved: "Ты остановился на лимите, а разговор с тех пор переехал на другой аккаунт. Продолжай с того места, где остановился.", reset: "Лимит, на котором ты остановился, сбросился. Продолжай с того места, где остановился." },
  "uk": { moved: "Ти зупинився на ліміті, а розмова відтоді переїхала на інший акаунт. Продовжуй з того місця, де зупинився.", reset: "Ліміт, на якому ти зупинився, скинувся. Продовжуй з того місця, де зупинився." },
  "es": { moved: "El límite de uso te detuvo, y esta conversación ha pasado desde entonces a otra cuenta. Sigue desde donde lo dejaste.", reset: "El límite de uso que te detuvo ya se ha reiniciado. Sigue desde donde lo dejaste." },
  "pt-BR": { moved: "O limite de uso te parou, e esta conversa passou desde então para outra conta. Continue de onde parou.", reset: "O limite de uso que te parou foi reiniciado. Continue de onde parou." },
  "de": { moved: "Das Nutzungslimit hat dich gestoppt, und dieses Gespräch läuft inzwischen auf einem anderen Konto. Mach dort weiter, wo du aufgehört hast.", reset: "Das Nutzungslimit, an dem du gestoppt hast, wurde zurückgesetzt. Mach dort weiter, wo du aufgehört hast." },
  "fr": { moved: "La limite d'utilisation t'a arrêté, et cette conversation est passée depuis sur un autre compte. Reprends là où tu t'es arrêté.", reset: "La limite d'utilisation qui t'a arrêté a été réinitialisée. Reprends là où tu t'es arrêté." },
  "ja": { moved: "利用上限で止まり、その後この会話は別のアカウントに移りました。止まったところから続けてください。", reset: "止まる原因になった利用上限がリセットされました。止まったところから続けてください。" },
  "ko": { moved: "사용 한도 때문에 멈췄고, 그 뒤로 이 대화는 다른 계정으로 옮겨졌습니다. 멈춘 곳에서 이어서 진행해 주세요.", reset: "멈추게 했던 사용 한도가 초기화됐습니다. 멈춘 곳에서 이어서 진행해 주세요." },
}

/** The panel's language as these words know it: the page's locale ids, or the editor's short code. */
export const carryOnLanguage = (language: string): string => {
  if (language in AFTER_RESTART) return language
  const short = language.split(/[-_]/)[0]?.toLowerCase() ?? ''
  if (short === 'zh') return 'zh-Hans'
  if (short === 'pt') return 'pt-BR'
  return short in AFTER_RESTART ? short : 'en'
}

/** What the agent is told, in the panel's language (the agent answers in the language it is spoken to). */
export const carryOnWords = (owed: Owed, language: string): string => {
  const lang = carryOnLanguage(language)
  if (owed.reason === 'accountSwitch') return AFTER_ACCOUNT_SWITCH[lang]
  if (owed.reason === 'restart') return AFTER_RESTART[lang]
  const limit = AFTER_LIMIT[lang]
  const words = owed.moved ? limit.moved : limit.reset
  return owed.helpersLost ? `${words} ${HELPERS_LOST[lang]}` : words
}

/** The words as they go into the conversation: inside the tag that names whose they are. */
export const forAgent = (reason: CarryOnReason, words: string): string => `<${CARRY_ON_TAG} reason="${reason}">${words}</${CARRY_ON_TAG}>`

// --- Limits ------------------------------------------------------------------------------------------------

/**
 * What a `rate_limit_event` says: whether the work is stopped, and when the window resets. Extra usage and
 * the grace period mean the work goes on; a reset already past is stale.
 */
export const rateLimitOf = (event: Record<string, unknown>, now = Date.now()): { stopped: boolean; resetsAt?: number } | undefined => {
  if (event.type !== 'rate_limit_event') return undefined
  const info = event.rate_limit_info as Record<string, unknown> | undefined
  if (!info || typeof info !== 'object') return undefined
  const flag = (name: string): boolean => info[name] === true
  const extraUsage = flag('isUsingOverage') || flag('overageInUse')
  const refused = typeof info.status === 'string' && info.status.toLowerCase() === 'rejected'
  // In seconds, as the CLI keeps it.
  const resetsAt = typeof info.resetsAt === 'number' ? info.resetsAt * 1000 : undefined
  const stale = resetsAt !== undefined && resetsAt <= now
  return { stopped: refused && !extraUsage && !flag('rateLimitGraceActive') && !stale, ...(resetsAt !== undefined ? { resetsAt } : {}) }
}

/** The conversation's own answer saying a limit refused the turn (not a subagent's). */
export const isLimitRefusal = (event: Record<string, unknown>): boolean =>
  event.type === 'assistant' && event.error === 'rate_limit' && (event.parent_tool_use_id === undefined || event.parent_tool_use_id === null)
