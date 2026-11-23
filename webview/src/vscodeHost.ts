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
 */
const applyScale = (message: unknown): void => {
  if (!message || typeof message !== 'object') return
  const { type, size } = message as { type?: unknown; size?: unknown }
  if (type !== 'typography' || typeof size !== 'number' || !(size > 0)) return
  document.documentElement.style.setProperty('zoom', String(textScale(size)))
}

/** How many times the page is scaled for a text size: against its design size, within sane bounds. */
export const textScale = (size: number): number => Math.min(2.5, Math.max(0.6, size / DESIGN_SIZE))

const install = (): void => {
  if (typeof window === 'undefined' || typeof window.acquireVsCodeApi !== 'function') return

  const vscode = window.acquireVsCodeApi()

  window.__accSend = (payload: string) => vscode.postMessage(payload)
  // VSCode's webview sits in a real window, so the browser's own clipboard reaches the system one,
  // images included: the bridge built for JetBrains' windowless browser would only lose those.
  window.__accNativeClipboard = true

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
