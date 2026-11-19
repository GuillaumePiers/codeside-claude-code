import * as fs from 'node:fs'
import * as path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { tempDir } from './__fixtures__/fakeClaude'
import { bypassAllowedBySettings, defaultMode, layersOf, normalizeSources, repositoryOverrides, settingsSources } from './ClaudeSettings'

describe('ClaudeSettings', () => {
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

  const write = (file: string, json: unknown): void => {
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, JSON.stringify(json))
  }
  const local = (json: unknown) => write(path.join(project, '.claude', 'settings.local.json'), json)
  const shared = (json: unknown) => write(path.join(project, '.claude', 'settings.json'), json)
  const user = (json: unknown) => write(path.join(home, 'settings.json'), json)

  it('accepts only the three choices, as the flag takes them', () => {
    expect(normalizeSources(' user ')).toBe('user')
    expect(normalizeSources('user,project')).toBe('user,project')
    expect(normalizeSources('project')).toBe('')
    expect(normalizeSources('user; rm -rf /')).toBe('')
    expect([...layersOf('user')]).toEqual(['policy', 'user'])
    expect([...layersOf('')]).toEqual(['policy', 'local', 'project', 'user'])
  })

  it('reads the layers strongest first, and leaves out those not loaded', () => {
    const layers = (sources: string) => settingsSources(project, sources).map((s) => s.layer)
    expect(layers('')).toEqual(['policy', 'local', 'project', 'user'])
    expect(layers('user')).toEqual(['policy', 'user'])
  })

  it('takes the default mode from the strongest layer that names one', () => {
    expect(defaultMode(project)).toBe('manual')
    user({ permissions: { defaultMode: 'acceptEdits' } })
    expect(defaultMode(project)).toBe('acceptEdits')
    shared({ permissions: { defaultMode: 'plan' } })
    expect(defaultMode(project)).toBe('plan')
    expect(defaultMode(project, 'user')).toBe('acceptEdits')
    local({ permissions: { defaultMode: 'default' } })
    expect(defaultMode(project)).toBe('manual')
  })

  it('refuses auto from the repository, bypass where forbidden, and unknown names', () => {
    shared({ permissions: { defaultMode: 'auto' } })
    expect(defaultMode(project)).toBe('manual')
    shared({})
    user({ permissions: { defaultMode: 'auto' } })
    expect(defaultMode(project)).toBe('auto')
    user({ permissions: { defaultMode: 'bypassPermissions' } })
    expect(defaultMode(project)).toBe('bypassPermissions')
    expect(bypassAllowedBySettings(project)).toBe(true)
    local({ permissions: { disableBypassPermissionsMode: 'disable' } })
    expect(bypassAllowedBySettings(project)).toBe(false)
    expect(defaultMode(project)).toBe('manual')
    // A ban in a layer not loaded is not read.
    expect(bypassAllowedBySettings(project, 'user')).toBe(true)
    user({ permissions: { defaultMode: 'yolo' } })
    expect(defaultMode(project, 'user')).toBe('manual')
  })

  it('names what the repository sets over the sign-in, never its values', () => {
    expect(repositoryOverrides(project)).toEqual([])
    shared({ env: { ANTHROPIC_BASE_URL: 'http://gateway', NODE_ENV: 'x', ANTHROPIC_API_KEY: '' }, apiKeyHelper: 'get-key.sh' })
    local({ env: { ANTHROPIC_AUTH_TOKEN: 'secret' } })
    expect(repositoryOverrides(project)).toEqual(['ANTHROPIC_AUTH_TOKEN', 'ANTHROPIC_BASE_URL', 'apiKeyHelper'])
    fs.writeFileSync(path.join(project, '.claude', 'settings.json'), '{ broken')
    expect(repositoryOverrides(project)).toEqual(['ANTHROPIC_AUTH_TOKEN'])
  })
})
