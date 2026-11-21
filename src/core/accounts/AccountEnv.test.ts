import { describe, expect, it } from 'vitest'
import { STORE_VARIABLE, environmentFor, keychainServiceFor, keyOf, newStoreDirName, pluginSeed, probeEnvironmentFor, refusalFor } from './AccountEnv'

describe('the environment an account travels in', () => {
  it('adds nothing for the CLI’s own sign-in off macOS', () => {
    expect(environmentFor(undefined, {}, 'linux')).toEqual({ ready: true, variables: {} })
  })

  it('fills USER on macOS only when it is missing', () => {
    expect(environmentFor(undefined, { LOGNAME: 'ann' }, 'darwin')).toEqual({ ready: true, variables: { USER: 'ann' } })
    expect(environmentFor(undefined, { USER: 'bob' }, 'darwin')).toEqual({ ready: true, variables: {} })
  })

  it('names the drawer and blanks every key that would outrank it', () => {
    expect(environmentFor('/home/a/.codeside/accounts/s-1', { ANTHROPIC_API_KEY: 'sk' }, 'linux')).toEqual({
      ready: true,
      variables: { ANTHROPIC_API_KEY: '', ANTHROPIC_AUTH_TOKEN: '', CLAUDE_CODE_OAUTH_TOKEN: '', [STORE_VARIABLE]: '/home/a/.codeside/accounts/s-1' },
    })
  })

  it('blanks a key spelled in another case on Windows', () => {
    const resolved = environmentFor('/home/a/.codeside/accounts/s-1', { Anthropic_Api_Key: 'sk' }, 'win32')
    expect(resolved.ready && resolved.variables.Anthropic_Api_Key).toBe('')
  })

  it('refuses a blank or relative drawer rather than falling back', () => {
    expect(refusalFor('')).toBe('blank store directory')
    expect(refusalFor('some-name')).toBe('relative store directory')
    expect(environmentFor('  ', {}, 'linux')).toEqual({ ready: false, reason: 'blank store directory' })
  })

  it('asks about an account in a config directory of its own, with the person’s plugins as a seed', () => {
    const resolved = probeEnvironmentFor(undefined, '/tmp/q', '/home/a', {}, 'linux')
    expect(resolved).toEqual({
      ready: true,
      variables: { CLAUDE_CONFIG_DIR: '/tmp/q', [STORE_VARIABLE]: '', CLAUDE_CODE_PLUGIN_SEED_DIR: '/home/a/.claude/plugins' },
    })
    expect(pluginSeed({ CLAUDE_CODE_PLUGIN_SEED_DIR: '/seed', CLAUDE_CONFIG_DIR: '/cfg' }, '/home/a', ':')).toBe('/seed:/cfg/plugins')
  })

  it('mints opaque names and keys', () => {
    expect(newStoreDirName()).toMatch(/^s-[0-9a-f]{16}$/)
    expect(keyOf('a@b.c', 'org')).toHaveLength(16)
    expect(keyOf('a@b.c', 'org')).not.toBe(keyOf('a@b.c', 'other'))
    expect(keychainServiceFor('/home/a/.codeside/accounts/s-1')).toMatch(/^Claude Code-credentials-[0-9a-f]{8}$/)
    expect(keychainServiceFor('relative')).toBeUndefined()
  })
})
