import * as fs from 'node:fs'
import * as path from 'node:path'
import { describe, expect, it } from 'vitest'
import { listProjectFiles } from './Files'
import { tempDir } from './__fixtures__/fakeClaude'

describe('listProjectFiles', () => {
  it('lists a linked folder as a folder, without walking into it', async () => {
    const root = tempDir()
    fs.mkdirSync(path.join(root, 'shared'))
    fs.writeFileSync(path.join(root, 'shared', 'a.ts'), '')
    fs.symlinkSync(path.join(root, 'shared'), path.join(root, 'linked'))
    fs.symlinkSync(root, path.join(root, 'shared', 'up'))

    expect(await listProjectFiles(root)).toEqual(['linked/', 'shared/', 'shared/a.ts', 'shared/up/'])
  })
})
