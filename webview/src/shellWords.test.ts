import { describe, expect, it } from 'vitest'
import { en } from './i18n/en'
import { fr } from './i18n/fr'
import { shellWord, shellWordsOf } from './shellWords'

describe('shellWords', () => {
  it('words a code in the panel language', () => {
    expect(shellWordsOf(fr, shellWord('conversationGone'))).toBe(fr.shellWords.conversationGone)
    expect(shellWordsOf(en, shellWord('mcpReconnecting', 'files'))).toBe('Reconnecting files…')
  })

  it('keeps a bar inside the argument', () => {
    expect(shellWordsOf(en, shellWord('stopTaskFailed', 'a|b'))).toBe("Couldn't stop the task: a|b")
  })

  it('shows anything else as it came', () => {
    expect(shellWordsOf(fr, 'Error: server not found')).toBe('Error: server not found')
    expect(shellWordsOf(fr, 'CODESIDE|nothingLikeThis')).toBe('CODESIDE|nothingLikeThis')
    expect(shellWordsOf(fr, 'CODESIDE|toString')).toBe('CODESIDE|toString')
  })
})
