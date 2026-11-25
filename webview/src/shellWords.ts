import type { Dict } from './i18n/en'

/**
 * What the IDE has to say in a text field of the protocol (an error row, the MCP or plugins strip, a failed
 * search...), said as a code the panel words in its own language: `CODESIDE|<code>|<argument>`.
 *
 * The argument is the last part and may itself hold `|` - an error from the CLI, a server's name. A text
 * that is not a code is shown as it came: most of what fills these fields is the CLI's own output.
 */
export const SHELL_WORDS = 'CODESIDE'

export type ShellWord = keyof Dict['shellWords']

export const shellWord = (code: ShellWord, argument?: string): string =>
  argument === undefined ? `${SHELL_WORDS}|${code}` : `${SHELL_WORDS}|${code}|${argument}`

export const shellWordsOf = (t: Dict, text: string): string => {
  if (!text.startsWith(`${SHELL_WORDS}|`)) return text
  const [, code = '', ...rest] = text.split('|')
  const all = t.shellWords as Record<string, string | ((argument: string) => string)>
  if (!Object.hasOwn(all, code)) return text
  const words = all[code]
  return typeof words === 'function' ? words(rest.join('|')) : words
}
