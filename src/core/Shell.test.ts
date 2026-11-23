import * as fs from 'node:fs'
import { describe, expect, it } from 'vitest'
import { MAX_OUTPUT_CHARS, runShell, shellLine } from './Shell'
import { tempDir } from './__fixtures__/fakeClaude'

describe('runShell', () => {
  it('runs in the folder given, with stdout and stderr apart', async () => {
    const dir = tempDir()
    const result = await runShell('pwd; echo oops >&2; exit 3', dir, 10_000, '/bin/sh')
    expect(result.exitCode).toBe(3)
    expect(result.stdout.trim().endsWith(dir.split('/').pop()!)).toBe(true)
    expect(result.stderr.trim()).toBe('oops')
  })

  it('gives a command reading input end-of-file rather than waiting', async () => {
    const result = await runShell('cat; echo done', tempDir(), 10_000, '/bin/sh')
    expect(result).toMatchObject({ exitCode: 0, stdout: 'done\n' })
  })

  it('kills a command past its time and says so, as `timeout` would', async () => {
    const started = Date.now()
    const result = await runShell('echo before >&2; sleep 30', tempDir(), 300, '/bin/sh')
    expect(Date.now() - started).toBeLessThan(5_000)
    expect(result.exitCode).toBe(124)
    expect(result.stderr).toBe('before\nTimed out after 0s and was killed.')
  })

  it('keeps a character whose bytes arrive in two pieces', async () => {
    const result = await runShell(`printf '\\303'; sleep 0.2; printf '\\251t\\303'; sleep 0.2; printf '\\251'`, tempDir(), 10_000, '/bin/sh')
    expect(result.stdout).toBe('été')
  })

  it('cuts a very long output', async () => {
    const result = await runShell(`head -c ${MAX_OUTPUT_CHARS + 500} /dev/zero | tr '\\\\0' a`, tempDir(), 10_000, '/bin/sh')
    expect(result.stdout.endsWith('\n… output truncated')).toBe(true)
    expect(result.stdout.length).toBe(MAX_OUTPUT_CHARS + '\n… output truncated'.length)
  })

  it('reports a shell that cannot start', async () => {
    const result = await runShell('true', tempDir(), 1_000, '/no/such/shell')
    expect(result.exitCode).toBe(-1)
    expect(result.stderr).toContain('Failed to run the command')
  })

  it('reads bash aliases from .bashrc, on a line of their own', () => {
    const [, , bash] = shellLine('/usr/bin/bash', 'pull')
    expect(bash.startsWith('[ -f ~/.bashrc ] && source ~/.bashrc\n')).toBe(true)
    expect(bash).toContain('\n(\npull\n)\n')
    expect(shellLine('/usr/bin/zsh', 'pull')[2].includes('bashrc')).toBe(false)
  })

  it.each(['/usr/bin/bash', '/usr/bin/zsh', '/usr/bin/fish'].filter((shell) => fs.existsSync(shell)))(
    'leaves out what %s says while it starts with no terminal',
    async (shell) => {
      const result = await runShell('echo out; echo err >&2', tempDir(), 20_000, shell)
      expect(result).toEqual({ exitCode: 0, stdout: 'out\n', stderr: 'err\n' })
    },
  )
})
