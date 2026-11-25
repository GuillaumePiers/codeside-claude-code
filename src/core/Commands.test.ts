import * as fs from 'node:fs'
import * as path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { tempDir } from './__fixtures__/fakeClaude'
import { scanCommands } from './Commands'

const write = (file: string, text: string): void => {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, text)
}

describe('scanCommands', () => {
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
    fs.rmSync(home, { recursive: true, force: true })
    fs.rmSync(project, { recursive: true, force: true })
  })

  it('finds nothing when there is nothing', () => {
    expect(scanCommands(project)).toEqual({})
  })

  it('reads commands, sub-folders and skills with their frontmatter', () => {
    write(
      path.join(project, '.claude', 'commands', 'deploy.md'),
      '---\ndescription: "Ship it"\nargument-hint: <env>\n---\nbody',
    )
    write(path.join(project, '.claude', 'commands', 'db', 'reset.md'), '---\r\ndescription: Wipe\r\n---\r\n')
    write(path.join(project, '.claude', 'commands', 'notes.txt'), 'not a command')
    write(path.join(project, '.claude', 'skills', 'review', 'SKILL.md'), "---\ndescription: 'Reviews'\n---\n")
    fs.mkdirSync(path.join(project, '.claude', 'skills', 'empty'), { recursive: true })
    write(path.join(home, 'commands', 'plain.md'), 'no frontmatter at all')

    expect(scanCommands(project)).toEqual({
      deploy: { description: 'Ship it', argumentHint: '<env>' },
      'db:reset': { description: 'Wipe', argumentHint: '' },
      review: { description: 'Reviews', argumentHint: '' },
      plain: { description: '', argumentHint: '' },
    })
  })

  it('reads a description written over several lines', () => {
    write(path.join(project, '.claude', 'skills', 'folded', 'SKILL.md'), '---\nname: folded\ndescription: >\n  Audits a cluster\n  for weak roles.\nlicense: MIT\n---\n')
    write(path.join(project, '.claude', 'skills', 'literal', 'SKILL.md'), '---\ndescription: |-\n  First line\n  Second line\n---\n')
    write(path.join(project, '.claude', 'skills', 'plain', 'SKILL.md'), '---\ndescription: Starts here\n  and goes on\nargument-hint: <x>\n---\n')

    expect(scanCommands(project)).toEqual({
      folded: { description: 'Audits a cluster for weak roles.', argumentHint: '' },
      literal: { description: 'First line\nSecond line', argumentHint: '' },
      plain: { description: 'Starts here and goes on', argumentHint: '<x>' },
    })
  })

  it('reads well past five hundred skills', () => {
    for (let i = 0; i < 700; i++) write(path.join(home, 'skills', `skill-${String(i).padStart(3, '0')}`, 'SKILL.md'), '---\ndescription: x\n---\n')
    expect(Object.keys(scanCommands(project))).toHaveLength(700)
  })

  it("lets the project's command win over a personal one of the same name", () => {
    write(path.join(project, '.claude', 'commands', 'same.md'), '---\ndescription: project\n---\n')
    write(path.join(home, 'commands', 'same.md'), '---\ndescription: personal\n---\n')
    expect(scanCommands(project).same.description).toBe('project')
  })

  it("names installed plugins' commands and skills after the plugin", () => {
    const install = path.join(home, 'plugins', 'cache', 'tools')
    write(path.join(install, 'commands', 'lint.md'), '---\ndescription: Lint\n---\n')
    write(path.join(install, 'skills', 'fix', 'SKILL.md'), '---\ndescription: Fix\n---\n')
    write(
      path.join(home, 'plugins', 'installed_plugins.json'),
      JSON.stringify({ plugins: { 'tools@market': [{ installPath: install }], 'broken@market': [{}] } }),
    )
    expect(scanCommands(project)).toEqual({
      'tools:lint': { description: 'Lint', argumentHint: '' },
      'tools:fix': { description: 'Fix', argumentHint: '' },
    })
  })

  it('ignores an unreadable plugin registry', () => {
    write(path.join(home, 'plugins', 'installed_plugins.json'), '{ not json')
    write(path.join(home, 'commands', 'ok.md'), '')
    expect(Object.keys(scanCommands(project))).toEqual(['ok'])
  })
})
