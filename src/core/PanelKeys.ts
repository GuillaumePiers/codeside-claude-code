/**
 * The panel's own keys drawn for the page (`panelKeys`): VSCode keybinding strings ("ctrl+shift+t") as
 * the caps the cheat sheet and the hover hints draw. On a Mac `cmd` is ⌘ and `alt` is ⌥, as the IDE
 * draws its own.
 */
export type PanelKeyName = 'nextTab' | 'previousTab' | 'newTab' | 'closeTab' | 'reopenTab' | 'queue' | 'openPanel'

interface Cap {
  glyph: string
  text: string
  side: string
}

const WORDS: Record<string, string> = {
  ctrl: 'Ctrl',
  shift: 'Shift',
  alt: 'Alt',
  enter: 'Enter',
  pagedown: 'PageDown',
  pageup: 'PageUp',
  tab: 'Tab',
  escape: 'Esc',
  space: 'Space',
  backspace: 'Backspace',
  delete: 'Delete',
}

const capOf = (part: string, mac: boolean): Cap => {
  const key = part.toLowerCase()
  if (key === 'cmd' || key === 'meta') return { glyph: 'command', text: '', side: '' }
  if (key === 'alt' && mac) return { glyph: 'option', text: '', side: '' }
  if (key === 'win') return { glyph: 'win', text: '', side: '' }
  if (key === 'left' || key === 'right' || key === 'up' || key === 'down') return { glyph: key, text: '', side: '' }
  return { glyph: '', text: WORDS[key] ?? (key.length === 1 ? key.toUpperCase() : part), side: '' }
}

/** "ctrl+k ctrl+w" is two strokes, each its caps. */
export const capsOf = (binding: string, mac: boolean): Cap[][] =>
  binding
    .trim()
    .split(/\s+/)
    .filter(Boolean)
    .map((stroke) => stroke.split('+').filter(Boolean).map((part) => capOf(part, mac)))

export const panelKeysMessage = (keys: Partial<Record<PanelKeyName, string[]>>, mac: boolean): Record<string, unknown> => ({
  type: 'panelKeys',
  keys: Object.fromEntries(Object.entries(keys).map(([name, bindings]) => [name, (bindings ?? []).flatMap((b) => capsOf(b, mac))])),
})
