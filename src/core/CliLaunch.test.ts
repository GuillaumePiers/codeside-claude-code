import * as fs from 'node:fs'
import * as path from 'node:path'
import { describe, expect, it } from 'vitest'
import { tempDir } from './__fixtures__/fakeClaude'
import { cliLaunch } from './CliLaunch'

const NPM_SHIM = `@ECHO off
GOTO start
:find_dp0
SET dp0=%~dp0
EXIT /b
:start
SETLOCAL
CALL :find_dp0
IF EXIST "%dp0%\\node.exe" (
  SET "_prog=%dp0%\\node.exe"
) ELSE (
  SET "_prog=node"
  SET PATHEXT=%PATHEXT:;.JS;=;%
)
endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\node_modules\\@anthropic-ai\\claude-code\\cli.js" %*
`

const PNPM_SHIM = `@SETLOCAL
@IF EXIST "%~dp0\\node.exe" (
  "%~dp0\\node.exe"  "%~dp0\\..\\@anthropic-ai\\claude-code\\cli.js" %*
) ELSE (
  @SET PATHEXT=%PATHEXT:;.JS;=;%
  node  "%~dp0\\..\\@anthropic-ai\\claude-code\\cli.js" %*
)
`

const write = (file: string, text = ''): string => {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, text)
  return file
}

const ARGS = ['-p', '--tools', '', '--system-prompt', 'two\nlines & more']

describe('cliLaunch', () => {
  it('leaves everything as it is outside Windows', () => {
    expect(cliLaunch('claude', ARGS, 'linux', { PATH: '' })).toEqual({ file: 'claude', args: ARGS })
  })

  it('starts a native claude.exe found on PATH directly, past the bash script npm puts beside it', () => {
    const empty = tempDir()
    const bin = tempDir()
    write(path.join(bin, 'claude'), '#!/bin/sh')
    const exe = write(path.join(bin, 'claude.exe'))
    expect(cliLaunch('claude', ARGS, 'win32', { Path: `${empty};"${bin}"`, PATHEXT: '.COM;.EXE;.BAT;.CMD' })).toEqual({ file: exe, args: ARGS })
  })

  it('runs the script of an npm shim with the node.exe beside it', () => {
    const bin = tempDir()
    write(path.join(bin, 'claude.cmd'), NPM_SHIM)
    const node = write(path.join(bin, 'node.exe'))
    const script = path.join(bin, 'node_modules', '@anthropic-ai', 'claude-code', 'cli.js')
    expect(cliLaunch('claude', ARGS, 'win32', { PATH: bin })).toEqual({ file: node, args: [script, ...ARGS] })
  })

  it('runs the script of a pnpm shim with the node found on PATH', () => {
    const bin = tempDir()
    const nodeDir = tempDir()
    write(path.join(bin, 'claude.cmd'), PNPM_SHIM)
    const node = write(path.join(nodeDir, 'node.exe'))
    const script = path.join(bin, '..', '@anthropic-ai', 'claude-code', 'cli.js')
    expect(cliLaunch('claude', ARGS, 'win32', { PATH: `${bin};${nodeDir}` })).toEqual({ file: node, args: [script, ...ARGS] })
  })

  it('starts the program a shim points at when it is an executable', () => {
    const bin = tempDir()
    const shim = write(path.join(bin, 'claude.cmd'), '@"%~dp0\\node_modules\\claude\\bin\\claude.exe" %*\n')
    expect(cliLaunch(shim, ARGS, 'win32', {})).toEqual({ file: path.join(bin, 'node_modules', 'claude', 'bin', 'claude.exe'), args: ARGS })
  })

  it('takes a path given with or without its extension', () => {
    const bin = tempDir()
    const exe = write(path.join(bin, 'claude.exe'))
    expect(cliLaunch(exe, ARGS, 'win32', {})).toEqual({ file: exe, args: ARGS })
    expect(cliLaunch(path.join(bin, 'claude'), ARGS, 'win32', {})).toEqual({ file: exe, args: ARGS })
  })

  it('never falls back to a shell: an unknown shim or a missing CLI is started as is, to fail visibly', () => {
    const bin = tempDir()
    const shim = write(path.join(bin, 'claude.cmd'), '@echo off\nsomething-else %*\n')
    expect(cliLaunch('claude', ARGS, 'win32', { PATH: bin })).toEqual({ file: shim, args: ARGS })
    expect(cliLaunch('claude', ARGS, 'win32', { PATH: tempDir() })).toEqual({ file: 'claude', args: ARGS })
  })
})
