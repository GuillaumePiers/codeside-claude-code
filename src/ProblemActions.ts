import * as vscode from 'vscode'
import { carryOnLanguage } from './core/CarryOns'
import type { Problem } from './core/Problems'

export const FIX_COMMAND = 'codeside.fixProblems'

const TITLES: Record<string, { one: string; all: string }> = {
  en: { one: 'Fix with Codeside', all: 'Fix all problems in this file with Codeside' },
  fr: { one: 'Corriger avec Codeside', all: 'Corriger tous les problèmes du fichier avec Codeside' },
  de: { one: 'Mit Codeside beheben', all: 'Alle Probleme dieser Datei mit Codeside beheben' },
  es: { one: 'Corregir con Codeside', all: 'Corregir todos los problemas del archivo con Codeside' },
  'pt-BR': { one: 'Corrigir com o Codeside', all: 'Corrigir todos os problemas do arquivo com o Codeside' },
  ru: { one: 'Исправить с Codeside', all: 'Исправить все проблемы файла с Codeside' },
  uk: { one: 'Виправити з Codeside', all: 'Виправити всі проблеми файлу з Codeside' },
  ja: { one: 'Codeside で修正', all: 'このファイルの問題をすべて Codeside で修正' },
  ko: { one: 'Codeside로 고치기', all: '이 파일의 모든 문제를 Codeside로 고치기' },
  'zh-Hans': { one: '用 Codeside 修复', all: '用 Codeside 修复此文件中的所有问题' },
}

const kept = (diagnostic: vscode.Diagnostic): boolean =>
  diagnostic.severity === vscode.DiagnosticSeverity.Error || diagnostic.severity === vscode.DiagnosticSeverity.Warning

const codeOf = (code: vscode.Diagnostic['code']): string | undefined => {
  if (code === undefined || code === '') return undefined
  return typeof code === 'object' ? String(code.value) : String(code)
}

const problemOf = (diagnostic: vscode.Diagnostic): Problem => {
  const { start, end } = diagnostic.range
  // A range that ends at the start of a line does not reach into it.
  const endLine = end.character === 0 && end.line > start.line ? end.line - 1 : end.line
  const code = codeOf(diagnostic.code)
  return {
    line: start.line + 1,
    column: start.character + 1,
    endLine: endLine + 1,
    severity: diagnostic.severity === vscode.DiagnosticSeverity.Error ? 'error' : 'warning',
    ...(code ? { code } : {}),
    ...(diagnostic.source ? { source: diagnostic.source } : {}),
    message: diagnostic.message,
  }
}

/**
 * "Fix with Codeside" in the light bulb: the problem under the cursor, and every problem of the file when it has
 * more than one. Both only fill the input field.
 */
export class ProblemActions implements vscode.CodeActionProvider {
  static readonly kinds = [vscode.CodeActionKind.QuickFix]

  provideCodeActions(document: vscode.TextDocument, _range: vscode.Range, context: vscode.CodeActionContext): vscode.CodeAction[] {
    if (document.uri.scheme !== 'file') return []
    const here = context.diagnostics.filter(kept)
    if (here.length === 0) return []
    const titles = TITLES[carryOnLanguage(vscode.env.language)] ?? TITLES.en
    const action = (title: string, diagnostics: vscode.Diagnostic[]) => {
      const fix = new vscode.CodeAction(title, vscode.CodeActionKind.QuickFix)
      fix.diagnostics = diagnostics
      fix.command = { command: FIX_COMMAND, title, arguments: [document.uri, diagnostics.map(problemOf)] }
      return fix
    }
    const actions = here.map((diagnostic) => action(titles.one, [diagnostic]))
    const all = vscode.languages.getDiagnostics(document.uri).filter(kept)
    if (all.length > 1) actions.push(action(titles.all, all))
    return actions
  }
}
