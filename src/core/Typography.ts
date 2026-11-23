/**
 * The panel's text size in the shape the page expects (protocol.ts, `typography`). The page scales its
 * whole layout from `size` (vscodeHost.ts).
 */

/** The page's design size, used when the editor gives none. */
export const DESIGN_SIZE = 13
export const TEXT_SIZE_MIN = 8
export const TEXT_SIZE_MAX = 32

/** A size the panel can hold as its own, or undefined for "follows the editor's". */
export const ownSize = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isInteger(value) && value >= TEXT_SIZE_MIN && value <= TEXT_SIZE_MAX
    ? value
    : undefined

/** The editor's font size, or the design size when it is missing or absurd. */
export const editorSize = (value: unknown): number =>
  typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : DESIGN_SIZE

export interface TextSizes {
  consoleSize: number
  /** 0 while the panel follows the editor's size. */
  textSize: number
  size: number
}

export const textSizes = (editorFontSize: unknown, chosen: unknown): TextSizes => {
  const consoleSize = editorSize(editorFontSize)
  const own = ownSize(chosen)
  const size = own ?? consoleSize
  return {
    consoleSize,
    textSize: own ?? 0,
    size,
  }
}
