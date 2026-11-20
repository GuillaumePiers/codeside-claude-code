import { createHash } from 'node:crypto'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

/**
 * Pictures and pasted files the panel hands the extension. Ported from PastedFiles.kt, ImagePreviews.kt
 * and ImageDownloads.kt.
 *
 * - Something pasted (a screenshot, a document) is kept as a file, so the attachment has a path that
 *   can be opened and named, rather than "Image #3". Kept two weeks, in the extension's own folder.
 * - A picture with no file of its own (read off a transcript, waiting in the queue) is written there
 *   too, named by its content, when somebody clicks it to open it.
 * - A picture the panel drew of itself (the statistics to share) goes to Downloads.
 */
const KEEP_DAYS = 14
const MAX_NAME = 80
const MAX_ATTEMPTS = 99
/** What a preview carries at most: the page shows it a few hundred pixels across. */
export const MAX_PREVIEW_BYTES = 8 * 1024 * 1024

const EXTENSIONS: Record<string, string> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/gif': 'gif',
  'image/webp': 'webp',
  'image/bmp': 'bmp',
  'image/svg+xml': 'svg',
  'image/tiff': 'tif',
  'application/pdf': 'pdf',
}
const MEDIA_TYPES: Record<string, string> = {
  ...Object.fromEntries(Object.entries(EXTENSIONS).map(([type, ext]) => [ext, type])),
  jpeg: 'image/jpeg',
}

const extensionOf = (mediaType: string): string => EXTENSIONS[mediaType.toLowerCase().split(';')[0].trim()] ?? 'png'

/** A name with nothing in it that could climb out of the folder. */
export const safeName = (name: string, mediaType: string, stamp: number): string => {
  const plain = (name.split(/[\\/]/).pop() ?? '')
    .replace(/[^\p{L}\p{N}._\- ]/gu, '')
    .trim()
    .replace(/^\.+/, '')
    .slice(0, MAX_NAME)
  if (plain && /\.[^.]+$/.test(plain)) return plain
  const extension = extensionOf(mediaType)
  return plain ? `${plain}.${extension}` : `pasted-${stamp}.${extension}`
}

/** The name, or the same with -2, -3... when it is taken. Claimed by creating the file. */
const freeFile = (folder: string, name: string): string => {
  const dot = name.lastIndexOf('.')
  const base = dot > 0 ? name.slice(0, dot) : name
  const extension = dot > 0 ? name.slice(dot) : ''
  for (let attempt = 1; attempt <= MAX_ATTEMPTS; attempt++) {
    const file = path.join(folder, attempt === 1 ? name : `${base}-${attempt}${extension}`)
    try {
      fs.writeFileSync(file, '', { flag: 'wx' })
      return file
    } catch {
      // Taken: the next one.
    }
  }
  return path.join(folder, name)
}

const sweep = (folder: string, now: number): void => {
  const deadline = now - KEEP_DAYS * 24 * 60 * 60 * 1000
  try {
    for (const name of fs.readdirSync(folder)) {
      const file = path.join(folder, name)
      try {
        const stat = fs.statSync(file)
        if (stat.isFile() && stat.mtimeMs < deadline) fs.rmSync(file)
      } catch {
        // Gone already.
      }
    }
  } catch {
    // No folder yet.
  }
}

export class Pictures {
  constructor(
    /** The folder pasted files are kept in. */
    private readonly folder: string,
    private readonly clock: () => number = Date.now,
  ) {}

  /** A pasted file written out; its path, or undefined when it could not be. */
  savePasted(name: string, mediaType: string, data: string): string | undefined {
    if (!data) return undefined
    const now = this.clock()
    fs.mkdirSync(this.folder, { recursive: true })
    sweep(this.folder, now)
    const file = freeFile(this.folder, safeName(name, mediaType, now))
    try {
      fs.writeFileSync(file, Buffer.from(data, 'base64'))
      return file
    } catch {
      // An empty file under a pasted name would be handed to the agent as the document itself.
      fs.rmSync(file, { force: true })
      return undefined
    }
  }

  /** A picture kept to be opened, named by its content: a second click opens the same file. */
  keep(bytes: Buffer, mediaType: string): string | undefined {
    try {
      const now = this.clock()
      fs.mkdirSync(this.folder, { recursive: true })
      sweep(this.folder, now)
      const name = createHash('sha256').update(bytes).digest('hex').slice(0, 16)
      const file = path.join(this.folder, `picture-${name}.${extensionOf(mediaType)}`)
      if (fs.existsSync(file) && fs.statSync(file).size === bytes.length) fs.utimesSync(file, now / 1000, now / 1000)
      else fs.writeFileSync(file, bytes)
      return file
    } catch {
      return undefined
    }
  }
}

/** A picture file as a data URL for the preview; undefined when it is no picture or too large to carry. */
export const dataUrlOfFile = (file: string): string | undefined => {
  try {
    const type = MEDIA_TYPES[path.extname(file).slice(1).toLowerCase()]
    if (!type?.startsWith('image/')) return undefined
    const stat = fs.statSync(file)
    if (!stat.isFile() || stat.size > MAX_PREVIEW_BYTES) return undefined
    return `data:${type};base64,${fs.readFileSync(file).toString('base64')}`
  } catch {
    return undefined
  }
}

/** The `index`-th picture of the transcript line `uuid`, as the CLI kept it. */
export const pictureInTranscript = (file: string, uuid: string, index: number): { mediaType: string; data: string } | undefined => {
  if (!uuid || index < 0) return undefined
  const needle = `"uuid":"${uuid}"`
  let line: string | undefined
  try {
    line = fs.readFileSync(file, 'utf8').split('\n').find((l) => l.startsWith('{') && l.includes(needle))
  } catch {
    return undefined
  }
  if (!line) return undefined
  try {
    const entry = JSON.parse(line) as { uuid?: string; message?: { content?: unknown } }
    if (entry.uuid !== uuid || !Array.isArray(entry.message?.content)) return undefined
    const pictures = (entry.message.content as Record<string, unknown>[]).filter((block) => block?.type === 'image')
    const source = pictures[index]?.source as Record<string, unknown> | undefined
    if (source?.type !== 'base64' || typeof source.data !== 'string') return undefined
    return { mediaType: typeof source.media_type === 'string' ? source.media_type : 'image/png', data: source.data }
  } catch {
    return undefined
  }
}

/** A picture the panel drew of itself, saved to Downloads (or home); the file written. */
export const saveDownload = (name: string, data: string, home = os.homedir()): string => {
  const downloads = path.join(home, 'Downloads')
  const folder = fs.existsSync(downloads) && fs.statSync(downloads).isDirectory() ? downloads : home
  let plain = (name.split(/[\\/]/).pop() ?? '').replace(/[^\p{L}\p{N}._-]/gu, '').replace(/^\.+/, '').slice(0, MAX_NAME)
  if (!plain) plain = 'codeside.png'
  else if (!/\.png$/i.test(plain)) plain = `${plain}.png`
  const file = freeFile(folder, plain)
  fs.writeFileSync(file, Buffer.from(data, 'base64'))
  return file
}
