import * as fs from 'node:fs'
import * as path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { tempDir } from './__fixtures__/fakeClaude'
import { commandFor, parseCatalog, settingsOf } from './ClaudeConfig'
import { readAgent } from './Agents'
import { BUILT_IN_INSTRUCTIONS, improveBody } from './Improver'
import { capsOf, panelKeysMessage } from './PanelKeys'

const CATALOG = 'Usage: /config key=value\n  autoCompact=true|false\n  language=<value>\n  outputStyle=default|Concise\n  editor=normal|vim\n  brandNew=a|b\n  autoCompact=dup'

describe('ClaudeConfig', () => {
  let home: string
  let project: string
  const saved = process.env.CLAUDE_CONFIG_DIR

  beforeEach(() => {
    home = tempDir()
    project = tempDir()
    process.env.CLAUDE_CONFIG_DIR = home
  })

  afterEach(() => {
    if (saved === undefined) delete process.env.CLAUDE_CONFIG_DIR
    else process.env.CLAUDE_CONFIG_DIR = saved
  })

  it('reads the catalogue the CLI prints', () => {
    expect(parseCatalog(CATALOG)).toEqual([
      { key: 'autoCompact', options: ['true', 'false'], free: false },
      { key: 'language', options: [], free: true },
      { key: 'outputStyle', options: ['default', 'Concise'], free: false },
      { key: 'editor', options: ['normal', 'vim'], free: false },
      { key: 'brandNew', options: ['a', 'b'], free: false },
    ])
  })

  it('reads each value where the CLI keeps it, and says what locks it', () => {
    fs.writeFileSync(path.join(home, '.claude.json'), JSON.stringify({ autoCompactEnabled: false, editorMode: 'emacs' }))
    fs.mkdirSync(path.join(project, '.claude'))
    fs.writeFileSync(path.join(project, '.claude', 'settings.json'), JSON.stringify({ language: 'French', outputStyle: 'Concise' }))
    expect(settingsOf(parseCatalog(CATALOG), project, '')).toEqual([
      { key: 'autoCompact', options: ['true', 'false'], value: 'false', group: 'work' },
      { key: 'language', options: [], free: true, value: 'French', group: 'work', lockedBy: 'project' },
      { key: 'outputStyle', options: ['default', 'Concise'], value: 'Concise', group: 'work', projectOnly: true },
      { key: 'editor', options: ['normal', 'vim'], value: 'normal', group: 'terminal' },
      { key: 'brandNew', options: ['a', 'b'], group: 'other' },
    ])
    // The project's layers not loaded: its value is not in force.
    expect(settingsOf(parseCatalog(CATALOG), project, 'user').find((s) => s.key === 'language')).toEqual({
      key: 'language', options: [], free: true, value: 'default', group: 'work',
    })
  })

  it('changes only a key the CLI listed, to a value it listed', () => {
    const catalog = parseCatalog(CATALOG)
    expect(commandFor(catalog, 'autoCompact', 'false')).toBe('/config autoCompact=false')
    expect(commandFor(catalog, 'autoCompact', 'maybe')).toBeUndefined()
    expect(commandFor(catalog, 'language', 'Japanese\n/evil')).toBe('/config language=Japanese /evil')
    expect(commandFor(catalog, 'unknown', 'x')).toBeUndefined()
  })
})

describe('the improve button', () => {
  it('sends the instructions, the attachments, the rewrites turned down and the draft', () => {
    const body = improveBody('', 'fix [[1]]', ['[[1]] src/a.ts'], ['first try'])
    expect(body.startsWith(BUILT_IN_INSTRUCTIONS)).toBe(true)
    expect(body).toContain('[[1]] src/a.ts')
    expect(body).toContain('<<<TURNED DOWN 1\nfirst try\nTURNED DOWN 1>>>')
    expect(body.endsWith('<<<DRAFT\nfix [[1]]\nDRAFT>>>\n')).toBe(true)
    expect(improveBody('Be brief.', 'x', [], []).startsWith('Be brief.\n\n')).toBe(true)
  })
})

describe('a workflow agent\'s transcript', () => {
  it('reads its errand, its steps and what it said last', () => {
    const lines = [
      { type: 'user', message: { content: 'Find the bug' } },
      { type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Read', input: { file_path: '/p/a.ts' } }, { type: 'text', text: 'looking' }] } },
      { type: 'assistant', message: { content: [{ type: 'tool_use', name: 'Bash', input: { command: 'npm test\nmore' } }] } },
      { type: 'assistant', message: { content: [{ type: 'text', text: 'Found it.' }] } },
    ].map((line) => JSON.stringify(line))
    expect(readAgent(lines)).toEqual({ found: true, prompt: 'Find the bug', steps: ['Read /p/a.ts', 'Bash npm test'], output: 'Found it.', truncated: false })
  })
})

describe('the panel keys', () => {
  it('draws a binding as caps, the Mac way on a Mac', () => {
    expect(capsOf('ctrl+shift+t', false)).toEqual([[
      { glyph: '', text: 'Ctrl', side: '' }, { glyph: '', text: 'Shift', side: '' }, { glyph: '', text: 'T', side: '' },
    ]])
    expect(capsOf('cmd+alt+enter', true)).toEqual([[
      { glyph: 'command', text: '', side: '' }, { glyph: 'option', text: '', side: '' }, { glyph: '', text: 'Enter', side: '' },
    ]])
    expect(panelKeysMessage({ newTab: ['ctrl+t'] }, false)).toEqual({ type: 'panelKeys', keys: { newTab: [[{ glyph: '', text: 'Ctrl', side: '' }, { glyph: '', text: 'T', side: '' }]] } })
  })
})
