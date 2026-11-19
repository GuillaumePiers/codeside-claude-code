import * as fs from 'node:fs'
import * as path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { fakeClaude, tempDir } from './__fixtures__/fakeClaude'
import { Plugins } from './Plugins'

describe('Plugins', () => {
  let home: string
  let argsFile: string
  let posted: Record<string, unknown>[]
  let executable: string
  const saved = process.env.CLAUDE_CONFIG_DIR

  beforeEach(() => {
    home = tempDir()
    argsFile = path.join(home, 'args.jsonl')
    process.env.CLAUDE_CONFIG_DIR = home
    process.env.FAKE_CLAUDE_ARGS = argsFile
    posted = []
    executable = fakeClaude()
  })

  afterEach(() => {
    if (saved === undefined) delete process.env.CLAUDE_CONFIG_DIR
    else process.env.CLAUDE_CONFIG_DIR = saved
    delete process.env.FAKE_CLAUDE_ARGS
    delete process.env.FAKE_CLAUDE_FAIL
    fs.rmSync(home, { recursive: true, force: true })
  })

  const plugins = (): Plugins =>
    new Plugins({ executable: () => executable, cwd: home, post: (message) => posted.push(message as Record<string, unknown>), log: () => {} })

  const runs = (): string[][] =>
    fs.readFileSync(argsFile, 'utf8').trim().split('\n').map((line) => JSON.parse(line) as string[])

  it('lists the installed and the available plugins in the page’s shape', async () => {
    fs.mkdirSync(path.join(home, 'plugins'))
    fs.writeFileSync(
      path.join(home, 'plugins', 'plugin-catalog-cache.json'),
      JSON.stringify({ catalog: { plugins: { 'fresh@market': { unique_installs: 1636 }, 'other@x': { unique_installs: 'many' } } } }),
    )
    await plugins().list()
    expect(runs()).toEqual([['plugin', 'list', '--json', '--available']])
    expect(posted).toEqual([
      {
        type: 'plugins',
        installed: [
          { id: 'tidy@market', version: '1.2.0', scope: 'user', enabled: true },
          { id: 'quiet@market', version: '0.1.0', scope: 'project', enabled: false },
        ],
        available: [
          { id: 'fresh@market', name: 'fresh', description: 'A fresh one.', marketplace: 'market', installCount: 1636 },
          { id: 'unknown@elsewhere', name: 'unknown', description: '', marketplace: 'elsewhere', installCount: 0 },
        ],
      },
    ])
  })

  it('counts no installs without the catalogue cache', async () => {
    await plugins().list()
    const message = posted[0] as { available: { installCount: number }[] }
    expect(message.available.map((plugin) => plugin.installCount)).toEqual([0, 0])
  })

  it('lists the marketplaces with where they come from', async () => {
    await plugins().marketplaces()
    expect(posted).toEqual([
      {
        type: 'marketplaces',
        marketplaces: [
          { name: 'market', source: 'owner/market' },
          { name: 'elsewhere', source: 'https://example.com/elsewhere.git' },
          { name: 'local', source: '/home/me/local-market' },
        ],
      },
    ])
  })

  it('reports a failed list instead of leaving the page waiting', async () => {
    process.env.FAKE_CLAUDE_FAIL = 'plugin list'
    await plugins().list()
    expect(posted).toEqual([{ type: 'pluginActionResult', ok: false, message: 'fake failure: plugin list' }])
  })

  it('reports a CLI that is not there', async () => {
    executable = path.join(home, 'no-such-claude')
    await plugins().marketplaces()
    expect(posted).toEqual([{ type: 'pluginActionResult', ok: false, message: 'The claude CLI did not answer.' }])
  })

  it('runs an action without -y, then sends the list again', async () => {
    await plugins().pluginAction('install', 'fresh@market')
    expect(runs()).toEqual([
      ['plugin', 'install', 'fresh@market'],
      ['plugin', 'list', '--json', '--available'],
    ])
    expect(posted.map((message) => message.type)).toEqual(['pluginActionResult', 'plugins'])
    expect(posted[0]).toEqual({ type: 'pluginActionResult', ok: true, message: '✔ Done: install fresh@market' })
  })

  it('passes a failed action on with the CLI’s message', async () => {
    process.env.FAKE_CLAUDE_FAIL = 'plugin disable'
    await plugins().pluginAction('disable', 'tidy@market')
    expect(posted[0]).toEqual({ type: 'pluginActionResult', ok: false, message: 'fake failure: plugin disable tidy@market' })
    expect(posted[1]?.type).toBe('plugins')
  })

  it('refuses an action on nothing without calling the CLI', async () => {
    await plugins().pluginAction('enable', '')
    expect(posted[0]).toEqual({ type: 'pluginActionResult', ok: false, message: 'Nothing to act on.' })
    expect(runs()).toEqual([['plugin', 'list', '--json', '--available']])
  })

  it('sends both lists again after a marketplace change', async () => {
    await plugins().marketplaceAction('add', 'owner/new')
    expect(runs()[0]).toEqual(['plugin', 'marketplace', 'add', 'owner/new'])
    expect(posted.map((message) => message.type).sort()).toEqual(['marketplaces', 'pluginActionResult', 'plugins'])
  })
})
