import { carryOnLanguage } from './CarryOns'

/**
 * The line in VSCode's status bar: what every tab and every scenario run is doing, said at once for the person
 * who is not looking at the panel. Someone waited on comes first, then a usage limit being sat out, then work
 * going on; with none of these the item is hidden.
 */
export interface TabFacts {
  id: string
  title: string
  running: boolean
  /** Permissions, plans and questions the CLI waits on in this tab. */
  waiting: number
  /** The end of a usage limit the tab sits out, in ms. */
  limitUntil?: number
}

export interface RunFacts {
  name: string
  /** Going on: starting or running. */
  going: boolean
  /** Standing on a question for the person. */
  blocked: boolean
}

export type StatusKind = 'waiting' | 'limit' | 'running'

export interface StatusSummary {
  kind: StatusKind
  /** With a codicon in front, as VSCode draws it. */
  text: string
  /** One line per tab or run, in the order of the kinds. */
  tooltip: string
  /** The tab a click puts on screen: the first one waited on, else the one sitting out the soonest limit. */
  focus?: string
}

interface Words {
  waiting: (n: number) => string
  limit: (time: string) => string
  running: (n: number) => string
  tabWaiting: string
  tabLimit: (time: string) => string
  tabRunning: string
  runBlocked: string
  runGoing: string
  untitled: string
  scenario: string
  open: string
}

const WORDS: Record<string, Words> = {
  en: {
    waiting: (n) => `${n} waiting for you`,
    limit: (time) => `limit until ${time}`,
    running: (n) => `${n} running`,
    tabWaiting: 'waiting for you',
    tabLimit: (time) => `usage limit, carries on at ${time}`,
    tabRunning: 'working',
    runBlocked: 'a question waits for you',
    runGoing: 'running',
    untitled: 'New tab',
    scenario: 'Scenario',
    open: 'Click to open the panel',
  },
  fr: {
    waiting: (n) => `${n} en attente`,
    limit: (time) => `limite jusqu'à ${time}`,
    running: (n) => `${n} en cours`,
    tabWaiting: 'attend votre réponse',
    tabLimit: (time) => `limite d'usage, reprise à ${time}`,
    tabRunning: 'au travail',
    runBlocked: 'une question attend votre réponse',
    runGoing: 'en cours',
    untitled: 'Nouvel onglet',
    scenario: 'Scénario',
    open: 'Cliquer pour ouvrir le panneau',
  },
  de: {
    waiting: (n) => `${n} warten auf dich`,
    limit: (time) => `Limit bis ${time}`,
    running: (n) => `${n} laufen`,
    tabWaiting: 'wartet auf dich',
    tabLimit: (time) => `Nutzungslimit, geht um ${time} weiter`,
    tabRunning: 'arbeitet',
    runBlocked: 'eine Frage wartet auf dich',
    runGoing: 'läuft',
    untitled: 'Neuer Tab',
    scenario: 'Szenario',
    open: 'Klicken, um das Panel zu öffnen',
  },
  es: {
    waiting: (n) => `${n} esperándote`,
    limit: (time) => `límite hasta las ${time}`,
    running: (n) => `${n} en curso`,
    tabWaiting: 'te está esperando',
    tabLimit: (time) => `límite de uso, sigue a las ${time}`,
    tabRunning: 'trabajando',
    runBlocked: 'una pregunta te espera',
    runGoing: 'en curso',
    untitled: 'Pestaña nueva',
    scenario: 'Escenario',
    open: 'Haz clic para abrir el panel',
  },
  'pt-BR': {
    waiting: (n) => `${n} esperando por você`,
    limit: (time) => `limite até ${time}`,
    running: (n) => `${n} em andamento`,
    tabWaiting: 'esperando por você',
    tabLimit: (time) => `limite de uso, continua às ${time}`,
    tabRunning: 'trabalhando',
    runBlocked: 'uma pergunta espera por você',
    runGoing: 'em andamento',
    untitled: 'Nova aba',
    scenario: 'Cenário',
    open: 'Clique para abrir o painel',
  },
  ru: {
    waiting: (n) => `ждут вас: ${n}`,
    limit: (time) => `лимит до ${time}`,
    running: (n) => `в работе: ${n}`,
    tabWaiting: 'ждёт вас',
    tabLimit: (time) => `лимит использования, продолжит в ${time}`,
    tabRunning: 'работает',
    runBlocked: 'вас ждёт вопрос',
    runGoing: 'идёт',
    untitled: 'Новая вкладка',
    scenario: 'Сценарий',
    open: 'Нажмите, чтобы открыть панель',
  },
  uk: {
    waiting: (n) => `чекають на вас: ${n}`,
    limit: (time) => `ліміт до ${time}`,
    running: (n) => `у роботі: ${n}`,
    tabWaiting: 'чекає на вас',
    tabLimit: (time) => `ліміт використання, продовжить о ${time}`,
    tabRunning: 'працює',
    runBlocked: 'на вас чекає запитання',
    runGoing: 'триває',
    untitled: 'Нова вкладка',
    scenario: 'Сценарій',
    open: 'Натисніть, щоб відкрити панель',
  },
  ja: {
    waiting: (n) => `${n} 件があなたを待っています`,
    limit: (time) => `${time} まで制限中`,
    running: (n) => `${n} 件実行中`,
    tabWaiting: 'あなたを待っています',
    tabLimit: (time) => `使用制限中、${time} に再開`,
    tabRunning: '作業中',
    runBlocked: '質問があなたを待っています',
    runGoing: '実行中',
    untitled: '新しいタブ',
    scenario: 'シナリオ',
    open: 'クリックしてパネルを開く',
  },
  ko: {
    waiting: (n) => `${n}개가 기다리는 중`,
    limit: (time) => `${time}까지 한도`,
    running: (n) => `${n}개 진행 중`,
    tabWaiting: '답을 기다리는 중',
    tabLimit: (time) => `사용 한도, ${time}에 이어서 진행`,
    tabRunning: '작업 중',
    runBlocked: '질문이 기다리는 중',
    runGoing: '진행 중',
    untitled: '새 탭',
    scenario: '시나리오',
    open: '클릭하여 패널 열기',
  },
  'zh-Hans': {
    waiting: (n) => `${n} 项在等你`,
    limit: (time) => `限额至 ${time}`,
    running: (n) => `${n} 项进行中`,
    tabWaiting: '在等你',
    tabLimit: (time) => `用量限额，${time} 继续`,
    tabRunning: '工作中',
    runBlocked: '有问题在等你回答',
    runGoing: '进行中',
    untitled: '新标签页',
    scenario: '场景',
    open: '点击打开面板',
  },
}

const clock = (at: number, language: string): string => {
  try {
    return new Date(at).toLocaleTimeString(language, { hour: '2-digit', minute: '2-digit' })
  } catch {
    return new Date(at).toLocaleTimeString('en', { hour: '2-digit', minute: '2-digit' })
  }
}

/** Nothing to say: undefined, and the item is hidden. */
export const statusSummary = (tabs: TabFacts[], runs: RunFacts[], language: string, now = Date.now()): StatusSummary | undefined => {
  const lang = carryOnLanguage(language)
  const words = WORDS[lang] ?? WORDS.en
  const timeOf = (at: number) => clock(at, lang)
  const name = (tab: TabFacts) => tab.title.trim() || words.untitled

  const waitingTabs = tabs.filter((tab) => tab.waiting > 0)
  const blockedRuns = runs.filter((run) => run.blocked)
  const limited = tabs
    .filter((tab) => tab.waiting === 0 && tab.limitUntil !== undefined && tab.limitUntil > now)
    .sort((a, b) => (a.limitUntil ?? 0) - (b.limitUntil ?? 0))
  const busyTabs = tabs.filter((tab) => tab.waiting === 0 && !limited.includes(tab) && tab.running)
  const goingRuns = runs.filter((run) => !run.blocked && run.going)

  const lines = [
    ...waitingTabs.map((tab) => `${name(tab)}: ${words.tabWaiting}`),
    ...blockedRuns.map((run) => `${words.scenario} ${run.name}: ${words.runBlocked}`),
    ...limited.map((tab) => `${name(tab)}: ${words.tabLimit(timeOf(tab.limitUntil ?? now))}`),
    ...busyTabs.map((tab) => `${name(tab)}: ${words.tabRunning}`),
    ...goingRuns.map((run) => `${words.scenario} ${run.name}: ${words.runGoing}`),
  ]
  if (lines.length === 0) return undefined
  const tooltip = [...lines, '', words.open].join('\n')

  const waiting = waitingTabs.length + blockedRuns.length
  if (waiting > 0) {
    return { kind: 'waiting', text: `$(bell) Claude: ${words.waiting(waiting)}`, tooltip, ...(waitingTabs[0] ? { focus: waitingTabs[0].id } : {}) }
  }
  const soonest = limited[0]
  if (soonest) {
    return { kind: 'limit', text: `$(clock) Claude: ${words.limit(timeOf(soonest.limitUntil ?? now))}`, tooltip, focus: soonest.id }
  }
  return { kind: 'running', text: `$(sync~spin) Claude: ${words.running(busyTabs.length + goingRuns.length)}`, tooltip }
}
