import { carryOnLanguage } from './CarryOns'

/**
 * The problems VSCode reports in a file, written out for the input field ("Fix with Codeside"): the person reads
 * and completes it before sending. Errors and warnings only, which the editor's side has already filtered.
 */
export interface Problem {
  /** 1-based, as a person counts. */
  line: number
  column: number
  endLine: number
  severity: 'error' | 'warning'
  code?: string
  source?: string
  message: string
}

export const MAX_PROBLEMS = 50

interface Words {
  one: string
  many: string
  error: string
  warning: string
  more: (n: number) => string
}

const WORDS: Record<string, Words> = {
  en: { one: 'Fix this problem:', many: 'Fix the problems in this file:', error: 'error', warning: 'warning', more: (n) => `… and ${n} more` },
  fr: { one: 'Corrige ce problème :', many: 'Corrige les problèmes de ce fichier :', error: 'erreur', warning: 'avertissement', more: (n) => `… et ${n} autres` },
  de: { one: 'Behebe dieses Problem:', many: 'Behebe die Probleme in dieser Datei:', error: 'Fehler', warning: 'Warnung', more: (n) => `… und ${n} weitere` },
  es: { one: 'Corrige este problema:', many: 'Corrige los problemas de este archivo:', error: 'error', warning: 'advertencia', more: (n) => `… y ${n} más` },
  'pt-BR': { one: 'Corrija este problema:', many: 'Corrija os problemas deste arquivo:', error: 'erro', warning: 'aviso', more: (n) => `… e mais ${n}` },
  ru: { one: 'Исправь эту проблему:', many: 'Исправь проблемы в этом файле:', error: 'ошибка', warning: 'предупреждение', more: (n) => `… и ещё ${n}` },
  uk: { one: 'Виправ цю проблему:', many: 'Виправ проблеми в цьому файлі:', error: 'помилка', warning: 'попередження', more: (n) => `… і ще ${n}` },
  ja: { one: 'この問題を修正して:', many: 'このファイルの問題を修正して:', error: 'エラー', warning: '警告', more: (n) => `… ほか ${n} 件` },
  ko: { one: '이 문제를 고쳐 줘:', many: '이 파일의 문제를 고쳐 줘:', error: '오류', warning: '경고', more: (n) => `… 외 ${n}개` },
  'zh-Hans': { one: '修复这个问题：', many: '修复这个文件里的问题：', error: '错误', warning: '警告', more: (n) => `… 还有 ${n} 个` },
}

const oneLine = (text: string): string => text.split('\n').map((part) => part.trim()).filter(Boolean).join(' ')

const describe = (problem: Problem, words: Words): string => {
  const kind = [words[problem.severity], problem.code].filter(Boolean).join(' ')
  const source = problem.source ? ` (${problem.source})` : ''
  return `${kind}${source}: ${oneLine(problem.message)}`
}

/** Errors before warnings, then in the order of the file. */
const ordered = (problems: Problem[]): Problem[] =>
  [...problems].sort((a, b) => (a.severity === b.severity ? 0 : a.severity === 'error' ? -1 : 1) || a.line - b.line || a.column - b.column)

/** One problem as a sentence; several as a list, one per line, cut at [MAX_PROBLEMS]. */
export const problemsText = (problems: Problem[], language: string): string => {
  const words = WORDS[carryOnLanguage(language)] ?? WORDS.en
  if (problems.length === 1) return `${words.one} ${describe(problems[0], words)}`
  const shown = ordered(problems).slice(0, MAX_PROBLEMS)
  const lines = shown.map((problem) => `- L${problem.line}:${problem.column} ${describe(problem, words)}`)
  if (problems.length > shown.length) lines.push(words.more(problems.length - shown.length))
  return [words.many, ...lines].join('\n')
}
