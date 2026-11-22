import { carryOnLanguage } from './CarryOns'

/** What a terminal selection keeps: its end, where a failure is said. */
export const MAX_TERMINAL_CHARS = 20_000

const CUT: Record<string, (n: number) => string> = {
  en: (n) => `… ${n} characters above cut`,
  fr: (n) => `… ${n} caractères plus haut coupés`,
  de: (n) => `… ${n} Zeichen weiter oben abgeschnitten`,
  es: (n) => `… ${n} caracteres anteriores recortados`,
  'pt-BR': (n) => `… ${n} caracteres anteriores cortados`,
  ru: (n) => `… выше обрезано символов: ${n}`,
  uk: (n) => `… вище обрізано символів: ${n}`,
  ja: (n) => `… 上の ${n} 文字は省略`,
  ko: (n) => `… 위쪽 ${n}자 생략`,
  'zh-Hans': (n) => `… 上方 ${n} 个字符已省略`,
}

/**
 * A terminal selection as a code block for the input field: its end kept past [MAX_TERMINAL_CHARS], the cut said in
 * the panel's language, and a fence longer than any run of backticks inside it.
 */
export const terminalBlock = (selection: string, language: string): string | undefined => {
  const text = selection.replace(/\r\n?/g, '\n').replace(/\s+$/, '')
  if (!text.trim()) return undefined
  const cut = text.length - MAX_TERMINAL_CHARS
  const kept = cut > 0 ? text.slice(cut).replace(/^[^\n]*\n/, '') : text
  const lines = cut > 0 ? `${(CUT[carryOnLanguage(language)] ?? CUT.en)(text.length - kept.length)}\n${kept}` : kept
  const longest = Math.max(2, ...[...lines.matchAll(/`+/g)].map((run) => run[0].length))
  const fence = '`'.repeat(longest + 1)
  return `${fence}text\n${lines}\n${fence}`
}
