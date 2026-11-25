import { execFileSync } from 'node:child_process'
import * as fs from 'node:fs'
import * as path from 'node:path'
import { describe, expect, it } from 'vitest'
import { tempDir } from './__fixtures__/fakeClaude'
import { applyToFile } from './ChangeRevert'
import { footprint, parseDiff, takeSnapshot, unquote } from './TurnFootprint'

const repo = (): string => {
  const root = fs.realpathSync(tempDir())
  const run = (...args: string[]) => execFileSync('git', args, { cwd: root, stdio: 'ignore' })
  run('init', '-q')
  run('config', 'user.email', 'test@example.com')
  run('config', 'user.name', 'Test')
  fs.writeFileSync(path.join(root, 'a.txt'), 'one\ntwo\nthree\n')
  fs.writeFileSync(path.join(root, 'gone.txt'), 'bye\n')
  fs.writeFileSync(path.join(root, '.gitignore'), 'ignored/\n')
  run('add', '.')
  run('commit', '-q', '-m', 'start')
  return root
}

const write = (root: string, name: string, text: string | Buffer) => {
  fs.mkdirSync(path.dirname(path.join(root, name)), { recursive: true })
  fs.writeFileSync(path.join(root, name), text)
}

describe('TurnFootprint', () => {
  it('names every file a turn changed, whatever changed it', async () => {
    const root = repo()
    // Not committed, and already there when the turn begins: not the turn's.
    write(root, 'a.txt', 'one\nTWO\nthree\n')
    write(root, 'notes.md', 'old\n')
    const snapshot = await takeSnapshot(root)
    expect(snapshot).toBeDefined()

    write(root, 'a.txt', 'one\nTWO\nthree\nfour\n')
    fs.rmSync(path.join(root, 'gone.txt'))
    write(root, 'src/new.ts', 'export {}\n')
    write(root, 'notes.md', 'new and longer\n')
    write(root, 'blob.bin', Buffer.from([0, 1, 2, 3]))
    write(root, 'ignored/out.js', 'x\n')

    const files = await footprint(snapshot!)
    const byName = new Map(files.map((file) => [path.relative(root, file.path), file]))
    expect([...byName.keys()].sort()).toEqual(['a.txt', 'blob.bin', 'gone.txt', 'notes.md', 'src/new.ts'])
    expect(byName.get('a.txt')).toMatchObject({ added: 1, removed: 0, edits: [{ kind: 'patch' }] })
    expect(byName.get('gone.txt')).toMatchObject({ deleted: true, removed: 1, edits: [{ kind: 'patch' }, { kind: 'remove' }] })
    expect(byName.get('src/new.ts')).toEqual({ path: path.join(root, 'src/new.ts'), added: 1, removed: 0, created: true, edits: [{ kind: 'create', content: 'export {}\n' }] })
    expect(byName.get('notes.md')).toEqual({ path: path.join(root, 'notes.md'), added: 0, removed: 0, uncounted: true })
    expect(byName.get('blob.bin')).toMatchObject({ created: true, uncounted: true })

    // What the page sends back to put a file back undoes the turn, and only the turn.
    expect(applyToFile(path.join(root, 'a.txt'), byName.get('a.txt')!.edits!, false)).toBe('reverted')
    expect(fs.readFileSync(path.join(root, 'a.txt'), 'utf8')).toBe('one\nTWO\nthree\n')
    expect(applyToFile(path.join(root, 'gone.txt'), byName.get('gone.txt')!.edits!, false)).toBe('reverted')
    expect(fs.readFileSync(path.join(root, 'gone.txt'), 'utf8')).toBe('bye\n')
  })

  it('says nothing for a turn that changed nothing, and has no footprint outside git', async () => {
    const root = repo()
    const snapshot = await takeSnapshot(root)
    expect(await footprint(snapshot!)).toEqual([])
    expect(await takeSnapshot(fs.realpathSync(tempDir()))).toBeUndefined()
  })

  it('never takes an untracked file cut from the first list for one the turn created', async () => {
    const root = repo()
    for (const name of ['b.log', 'c.log', 'd.log']) write(root, name, `${name}\n`)
    await new Promise((resolve) => setTimeout(resolve, 20))
    const snapshot = await takeSnapshot(root, 3_000, 2)
    expect(snapshot).toMatchObject({ complete: false })

    // b.log goes: the second list slides, and d.log, there all along, comes into it.
    fs.rmSync(path.join(root, 'b.log'))
    write(root, '0-new.txt', 'made by the turn\n')
    const files = await footprint(snapshot!, 5_000, 2)
    const byName = new Map(files.map((file) => [path.relative(root, file.path), file]))
    expect(byName.has('d.log')).toBe(false)
    expect(byName.get('0-new.txt')).toEqual({ path: path.join(root, '0-new.txt'), added: 0, removed: 0, created: true, uncounted: true })
    expect(byName.get('b.log')).toMatchObject({ deleted: true, uncounted: true })
  })

  it('reads the names git quotes, and undoes the turn in them', async () => {
    const root = repo()
    const odd = ['tab\there.txt', 'say "hi".txt', 'back\\slash é.txt']
    for (const name of odd) write(root, name, 'one\n')
    execFileSync('git', ['add', '.'], { cwd: root })
    execFileSync('git', ['commit', '-q', '-m', 'odd'], { cwd: root })
    const snapshot = await takeSnapshot(root)
    for (const name of odd) write(root, name, 'one\ntwo\n')

    const files = await footprint(snapshot!)
    expect(files.map((file) => path.relative(root, file.path)).sort()).toEqual([...odd].sort())
    for (const file of files) expect(applyToFile(file.path, file.edits!, false)).toBe('reverted')
    expect(unquote('"\\303\\251t\\303\\251 \\"x\\" 🙂"')).toBe('été "x" 🙂')
    expect(unquote('plain.txt')).toBe('plain.txt')
  })

  it('works in a repository with no commit yet', async () => {
    const root = fs.realpathSync(tempDir())
    execFileSync('git', ['init', '-q'], { cwd: root })
    const snapshot = await takeSnapshot(root)
    write(root, 'first.txt', 'hello\n')
    expect(await footprint(snapshot!)).toEqual([{ path: path.join(root, 'first.txt'), added: 1, removed: 0, created: true, edits: [{ kind: 'create', content: 'hello\n' }] }])
  })

  it('reads hunks the way the CLI writes them, end of file marks included', () => {
    const diff = [
      'diff --git a/x.txt b/x.txt',
      'index 1..2 100644',
      '--- a/x.txt',
      '+++ b/x.txt',
      '@@ -1,2 +1,2 @@',
      ' a',
      '-b',
      '\\ No newline at end of file',
      '+B',
      '\\ No newline at end of file',
      'diff --git a/img.png b/img.png',
      'Binary files a/img.png and b/img.png differ',
      '',
    ].join('\n')
    expect(parseDiff(diff)).toEqual([
      { name: 'x.txt', created: false, deleted: false, binary: false, hunks: [{ oldStart: 1, newStart: 1, lines: [' a', '-b', '\\ No newline at end of file', '+B', '\\ No newline at end of file'] }] },
      { name: 'img.png', created: false, deleted: false, binary: true, hunks: [] },
    ])
  })
})
