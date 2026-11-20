import * as fs from 'node:fs'
import * as path from 'node:path'
import { describe, expect, it } from 'vitest'
import { tempDir } from './__fixtures__/fakeClaude'
import { ClosedTabs, chatKey, panelKey } from './ClosedTabs'
import { Pictures, dataUrlOfFile, pictureInTranscript, safeName, saveDownload } from './Pictures'

const PNG = Buffer.from('iVBORw0KGgo=', 'base64')

describe('Pictures', () => {
  it('names a paste safely, and never over another', () => {
    expect(safeName('../../etc/passwd', 'image/png', 1)).toBe('passwd.png')
    expect(safeName('', 'image/jpeg', 7)).toBe('pasted-7.jpg')
    expect(safeName('report.pdf', 'application/pdf', 1)).toBe('report.pdf')
    expect(safeName('.hidden', 'image/png', 1)).toBe('hidden.png')
    const folder = tempDir()
    const pictures = new Pictures(folder)
    const one = pictures.savePasted('shot.png', 'image/png', PNG.toString('base64'))!
    const two = pictures.savePasted('shot.png', 'image/png', PNG.toString('base64'))!
    expect([path.basename(one), path.basename(two)]).toEqual(['shot.png', 'shot-2.png'])
    expect(fs.readFileSync(one)).toEqual(PNG)
  })

  it('sweeps pastes older than two weeks', () => {
    const folder = tempDir()
    const old = path.join(folder, 'old.png')
    fs.writeFileSync(old, PNG)
    const long = (Date.now() - 15 * 24 * 3600 * 1000) / 1000
    fs.utimesSync(old, long, long)
    new Pictures(folder).savePasted('', 'image/png', 'AA==')
    expect(fs.existsSync(old)).toBe(false)
  })

  it('keeps a picture by its content, once', () => {
    const pictures = new Pictures(tempDir())
    const a = pictures.keep(PNG, 'image/png')
    expect(pictures.keep(PNG, 'image/png')).toBe(a)
    expect(a).toMatch(/picture-[0-9a-f]{16}\.png$/)
  })

  it('reads a picture file and a transcript\'s picture for the preview', () => {
    const dir = tempDir()
    const file = path.join(dir, 'a.png')
    fs.writeFileSync(file, PNG)
    expect(dataUrlOfFile(file)).toBe(`data:image/png;base64,${PNG.toString('base64')}`)
    fs.writeFileSync(path.join(dir, 'b.txt'), 'x')
    expect(dataUrlOfFile(path.join(dir, 'b.txt'))).toBeUndefined()
    const transcript = path.join(dir, 't.jsonl')
    fs.writeFileSync(
      transcript,
      JSON.stringify({
        type: 'user',
        uuid: 'u1',
        message: { content: [{ type: 'text', text: 'x' }, { type: 'image', source: { type: 'base64', media_type: 'image/gif', data: 'R0lG' } }] },
      }) + '\n',
    )
    expect(pictureInTranscript(transcript, 'u1', 0)).toEqual({ mediaType: 'image/gif', data: 'R0lG' })
    expect(pictureInTranscript(transcript, 'u1', 1)).toBeUndefined()
    expect(pictureInTranscript(transcript, 'other', 0)).toBeUndefined()
  })

  it('saves a drawn picture into Downloads', () => {
    const home = tempDir()
    fs.mkdirSync(path.join(home, 'Downloads'))
    expect(saveDownload('../stats', PNG.toString('base64'), home)).toBe(path.join(home, 'Downloads', 'stats.png'))
    expect(saveDownload('', PNG.toString('base64'), home)).toBe(path.join(home, 'Downloads', 'codeside.png'))
  })
})

describe('ClosedTabs', () => {
  const chat = (id: string, conversationId?: string, closedAt = 1) => ({
    kind: 'chat' as const, key: chatKey({ id, conversationId }), title: id, closedAt, tab: { id, conversationId },
  })

  it('keeps the latest first, one row per conversation, up to the limit', () => {
    const closed = new ClosedTabs(2)
    closed.push(chat('a', 'c1'))
    closed.push(chat('b', 'c2'))
    closed.push(chat('a2', 'c1'))
    expect(closed.list().map((e) => e.title)).toEqual(['a2', 'b'])
    closed.push({ kind: 'panel', key: panelKey('stats'), id: 'stats', title: 'Stats', closedAt: 2 })
    expect(closed.list().map((e) => e.key)).toEqual(['panel:stats', 'chat:c1'])
  })

  it('opens the latest that is not open already, or the one named', () => {
    const closed = new ClosedTabs()
    closed.push(chat('a', 'c1'))
    closed.push(chat('b', 'c2'))
    expect(closed.take(undefined, (e) => e.title === 'b')?.title).toBe('a')
    expect(closed.list()).toEqual([])
    closed.push(chat('c', 'c3'))
    expect(closed.take('chat:c3', () => false)?.title).toBe('c')
    expect(closed.take('chat:nope', () => false)).toBeUndefined()
  })

  it('forgets a trashed conversation, and keeps only chats between restarts', () => {
    const closed = new ClosedTabs()
    closed.push(chat('a', 'c1'))
    closed.push({ kind: 'panel', key: panelKey('p'), id: 'p', title: 'P', closedAt: 5 })
    expect(closed.forget('c1')).toBe(true)
    expect(closed.chats()).toEqual([])
    closed.load([chat('x', 'c9', 3)])
    expect(closed.message()).toEqual({
      type: 'closedTabs',
      tabs: [
        { key: 'panel:p', title: 'P', closedAt: 5, kind: 'panel', id: 'p' },
        { key: 'chat:c9', title: 'x', closedAt: 3, kind: 'chat', conversationId: 'c9' },
      ],
    })
  })
})
