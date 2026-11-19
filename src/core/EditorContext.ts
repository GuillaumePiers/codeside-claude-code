/**
 * What the editor beside the panel shows: the open file and the selected lines. Ported from
 * EditorContext.kt. The panel shows it as a chip next to the input field, and when a message goes
 * out it travels along as a note, the same note the terminal's IDE integration writes.
 */
export interface EditorSnapshot {
  /** Relative to the project root, or absolute for a file outside it. */
  path: string
  name: string
  selection?: { startLine: number; endLine: number; text?: string }
}

/** A longer selection is named by its lines only; the agent reads them itself. */
export const MAX_SELECTION_CHARS = 20_000

const MAYBE = 'This may or may not be related to the current task.'

/** The note added to a message. The wording is the CLI's own; keep it, the replay reads it back. */
export const reminder = (snapshot: EditorSnapshot): string => {
  const selection = snapshot.selection
  let body: string
  if (!selection) {
    body = `The user opened the file ${snapshot.path} in the IDE. ${MAYBE}`
  } else if (selection.text === undefined) {
    body =
      `The user selected the lines ${selection.startLine} to ${selection.endLine} from ` +
      `${snapshot.path} in the IDE - too long to include here, read the file for them. ${MAYBE}`
  } else {
    body =
      `The user selected the lines ${selection.startLine} to ${selection.endLine} from ` +
      `${snapshot.path}:\n${selection.text}\n\n${MAYBE}`
  }
  return `<system-reminder>\n${body}\n</system-reminder>`
}

/** The same thing as the panel draws it (EditorRef in protocol.ts): no selected text. */
export const descriptor = (snapshot: EditorSnapshot): Record<string, unknown> => ({
  path: snapshot.path,
  name: snapshot.name,
  ...(snapshot.selection ? { from: snapshot.selection.startLine, to: snapshot.selection.endLine } : {}),
})
