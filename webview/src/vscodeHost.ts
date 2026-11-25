/**
 * Codeside: the VSCode side of the bridge.
 *
 * The original panel talks to its JetBrains shell through window.__accSend (page -> shell) and
 * window.__accReceive (shell -> page), and waits for an 'acc:ready' event once both are in place.
 * Inside a VSCode webview the channel is acquireVsCodeApi().postMessage one way and the window
 * 'message' event the other, so this file installs the same two functions on top of it. Nothing else
 * in the interface has to know which editor it runs in.
 *
 * Outside VSCode (the browser dev server, the harness) acquireVsCodeApi does not exist and this
 * file does nothing.
 */

import { DESIGN_SIZE } from './textSize'

declare global {
  interface Window {
    acquireVsCodeApi?: () => { postMessage: (message: unknown) => void }
  }
}

/**
 * Played inside the page: the extension host has no audio. Paths are relative to the page's <base>.
 *
 * The webview only lets a media element start during a user gesture, and an alert comes from the
 * extension, never from one. An AudioContext resumed once during a gesture keeps running, so the
 * sounds go through it, and it is resumed on the first press or key in the panel.
 */
let audioContext: AudioContext | undefined
const decoded = new Map<string, Promise<AudioBuffer>>()

const contextOf = (): AudioContext => (audioContext ??= new AudioContext())

const unlockAudio = (): void => {
  const context = contextOf()
  if (context.state === 'suspended') void context.resume()
}

const bufferOf = (context: AudioContext, file: string): Promise<AudioBuffer> => {
  let buffer = decoded.get(file)
  if (!buffer) {
    buffer = fetch(`sounds/${encodeURIComponent(file)}`)
      .then((response) => {
        if (!response.ok) throw new Error(`HTTP ${response.status}`)
        return response.arrayBuffer()
      })
      .then((bytes) => context.decodeAudioData(bytes))
    buffer.catch(() => decoded.delete(file))
    decoded.set(file, buffer)
  }
  return buffer
}

const playSound = (file: string, volume: number): void => {
  const trace = (reason: string) =>
    window.__accSend?.(JSON.stringify({ type: 'trace', message: `sound ${file} did not play: ${reason}` }))
  const context = contextOf()
  if (context.state !== 'running') {
    trace(`audio is ${context.state} (no press or key in the panel yet)`)
    return
  }
  bufferOf(context, file)
    .then((buffer) => {
      const gain = context.createGain()
      gain.gain.value = Math.max(0, Math.min(1, volume / 100))
      gain.connect(context.destination)
      const source = context.createBufferSource()
      source.buffer = buffer
      source.connect(gain)
      source.start()
    })
    .catch((error: unknown) => trace(String(error)))
}

/**
 * The page is drawn at a design size and scaled as a whole, as the JetBrains shell does with its
 * browser's zoom: paddings, chips and icons grow with the text. A VSCode webview has no zoom of its own.
 *
 * CSS `zoom` on the root is not a browser's zoom: rectangles, pointer positions, the window's size and
 * `@media` lengths stay in screen pixels, while the lengths the page writes (`style.left`) are zoomed
 * again. The page was written for a browser's zoom, where all of them are CSS pixels; installZoomedGeometry
 * makes them so.
 */
let scale = 1

const applyScale = (message: unknown): void => {
  if (!message || typeof message !== 'object') return
  const { type, size } = message as { type?: unknown; size?: unknown }
  if (type !== 'typography' || typeof size !== 'number' || !(size > 0)) return
  const next = textScale(size)
  if (next === scale) return
  scale = next
  document.documentElement.style.setProperty('zoom', String(scale))
  rescaleMedia()
}

/** How many times the page is scaled for a text size: against its design size, within sane bounds. */
export const textScale = (size: number): number => Math.min(2.5, Math.max(0.6, size / DESIGN_SIZE))

/** A media query's pixel lengths as the screen counts them at [factor]: `(max-width: 480px)` at 1.5 is 720px. */
export const scaleMediaText = (text: string, factor: number): string =>
  factor === 1 ? text : text.replace(/(\d*\.?\d+)px\b/g, (_, value: string) => `${Math.round(Number(value) * factor * 1000) / 1000}px`)

const scaledRect = (rect: DOMRect): DOMRect =>
  scale === 1 ? rect : new DOMRect(rect.x / scale, rect.y / scale, rect.width / scale, rect.height / scale)

const scaledRects = (rects: DOMRectList): DOMRectList => {
  if (scale === 1) return rects
  const list = Array.from(rects, scaledRect)
  return Object.assign(list, { item: (index: number) => list[index] ?? null }) as unknown as DOMRectList
}

/** Each `@media` rule's text as the stylesheet wrote it, rewritten from at every scale. */
const writtenMedia = new WeakMap<CSSMediaRule, string>()

const rescaleRules = (rules: CSSRuleList): void => {
  for (const rule of Array.from(rules)) {
    if (rule instanceof CSSMediaRule) {
      const written = writtenMedia.get(rule) ?? rule.media.mediaText
      writtenMedia.set(rule, written)
      const wanted = scaleMediaText(written, scale)
      if (rule.media.mediaText !== wanted) rule.media.mediaText = wanted
    }
    if ('cssRules' in rule) rescaleRules((rule as CSSGroupingRule).cssRules)
  }
}

const rescaleMedia = (): void => {
  for (const sheet of Array.from(document.styleSheets)) {
    try {
      rescaleRules(sheet.cssRules)
    } catch {
      // Another origin's sheet cannot be read; the page has none.
    }
  }
  for (const query of liveQueries) query()
}

/** Re-evaluates each media query list the page holds after the scale changes. */
const liveQueries = new Set<() => void>()

/**
 * A query list that follows the scale: the native one is replaced at each change, the page's listeners stay,
 * and a change of the answer is told to them as the browser would.
 */
const scaledMatchMedia = (native: (query: string) => MediaQueryList) => (query: string): MediaQueryList => {
  if (!/px\b/.test(query)) return native(query)
  const target = new EventTarget()
  let list = native(scaleMediaText(query, scale))
  let onchange: ((this: MediaQueryList, event: MediaQueryListEvent) => unknown) | null = null
  const legacy = new Map<unknown, EventListener>()
  const tell = (): void => {
    const event = new MediaQueryListEvent('change', { matches: list.matches, media: query })
    target.dispatchEvent(event)
    onchange?.call(scaled, event)
  }
  list.addEventListener('change', tell)
  const scaled = {
    get matches() {
      return list.matches
    },
    media: query,
    get onchange() {
      return onchange
    },
    set onchange(handler) {
      onchange = handler
    },
    addEventListener: target.addEventListener.bind(target),
    removeEventListener: target.removeEventListener.bind(target),
    dispatchEvent: target.dispatchEvent.bind(target),
    addListener: (handler: ((this: MediaQueryList, event: MediaQueryListEvent) => unknown) | null) => {
      if (!handler || legacy.has(handler)) return
      const listener = (event: Event) => handler.call(scaled, event as MediaQueryListEvent)
      legacy.set(handler, listener)
      target.addEventListener('change', listener)
    },
    removeListener: (handler: unknown) => {
      const listener = legacy.get(handler)
      if (listener) target.removeEventListener('change', listener)
      legacy.delete(handler)
    },
  } as MediaQueryList
  liveQueries.add(() => {
    const was = list.matches
    list.removeEventListener('change', tell)
    list = native(scaleMediaText(query, scale))
    list.addEventListener('change', tell)
    if (list.matches !== was) tell()
  })
  return scaled
}

/** Swaps a getter on [owner] for one that divides what it gave by the scale. */
const divideGetter = (owner: object, name: string): void => {
  const descriptor = Object.getOwnPropertyDescriptor(owner, name)
  const get = descriptor?.get
  if (!get) return
  Object.defineProperty(owner, name, {
    ...descriptor,
    get(this: unknown) {
      const value = get.call(this) as number
      return scale === 1 ? value : value / scale
    },
  })
}

const installZoomedGeometry = (): void => {
  const elementRect = Element.prototype.getBoundingClientRect
  const elementRects = Element.prototype.getClientRects
  const rangeRect = Range.prototype.getBoundingClientRect
  const rangeRects = Range.prototype.getClientRects
  Element.prototype.getBoundingClientRect = function () {
    return scaledRect(elementRect.call(this))
  }
  Element.prototype.getClientRects = function () {
    return scaledRects(elementRects.call(this))
  }
  Range.prototype.getBoundingClientRect = function () {
    return scaledRect(rangeRect.call(this))
  }
  Range.prototype.getClientRects = function () {
    return scaledRects(rangeRects.call(this))
  }

  for (const name of ['clientX', 'clientY', 'pageX', 'pageY', 'x', 'y']) divideGetter(MouseEvent.prototype, name)
  if (typeof Touch !== 'undefined') for (const name of ['clientX', 'clientY', 'pageX', 'pageY']) divideGetter(Touch.prototype, name)
  for (const name of ['innerWidth', 'innerHeight']) {
    if (Object.getOwnPropertyDescriptor(window, name)) divideGetter(window, name)
    else divideGetter(Window.prototype, name)
  }

  const elementFromPoint = Document.prototype.elementFromPoint
  const elementsFromPoint = Document.prototype.elementsFromPoint
  Document.prototype.elementFromPoint = function (x: number, y: number) {
    return elementFromPoint.call(this, x * scale, y * scale)
  }
  Document.prototype.elementsFromPoint = function (x: number, y: number) {
    return elementsFromPoint.call(this, x * scale, y * scale)
  }
  const caretRange = (Document.prototype as { caretRangeFromPoint?: (x: number, y: number) => Range | null }).caretRangeFromPoint
  if (caretRange) {
    Object.assign(Document.prototype, {
      caretRangeFromPoint(this: Document, x: number, y: number) {
        return caretRange.call(this, x * scale, y * scale)
      },
    })
  }

  window.matchMedia = scaledMatchMedia(window.matchMedia.bind(window))
  // Stylesheets arrive later too: a lazily loaded part brings its own.
  new MutationObserver((changes) => {
    for (const change of changes) {
      for (const node of Array.from(change.addedNodes)) {
        if (node instanceof HTMLLinkElement) node.addEventListener('load', () => scale !== 1 && rescaleMedia(), { once: true })
      }
    }
    if (scale !== 1) rescaleMedia()
  }).observe(document.head, { childList: true, subtree: true })
}

const install = (): void => {
  if (typeof window === 'undefined' || typeof window.acquireVsCodeApi !== 'function') return

  const vscode = window.acquireVsCodeApi()

  window.__accSend = (payload: string) => vscode.postMessage(payload)
  // VSCode's webview sits in a real window, so the browser's own clipboard reaches the system one,
  // images included: the bridge built for JetBrains' windowless browser would only lose those.
  window.__accNativeClipboard = true

  installZoomedGeometry()

  window.addEventListener('pointerdown', unlockAudio, true)
  window.addEventListener('keydown', unlockAudio, true)

  window.addEventListener('message', (event: MessageEvent) => {
    // Not a panel message: the extension asking for one of the alert sounds (public/sounds).
    const data = event.data as { codesideSound?: unknown; volume?: unknown } | null
    if (data && typeof data === 'object' && typeof data.codesideSound === 'string') {
      playSound(data.codesideSound, typeof data.volume === 'number' ? data.volume : 100)
      return
    }
    // The extension sends either one message or a batch, exactly as the original shell did.
    if (Array.isArray(event.data)) event.data.forEach(applyScale)
    else applyScale(event.data)
    window.__accReceive?.(event.data)
  })

  window.dispatchEvent(new Event('acc:ready'))
}

install()

export {}
