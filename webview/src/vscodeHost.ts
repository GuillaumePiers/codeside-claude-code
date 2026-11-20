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

declare global {
  interface Window {
    acquireVsCodeApi?: () => { postMessage: (message: unknown) => void }
  }
}

/** Played inside the page: the extension host has no audio. Paths are relative to the page's <base>. */
const playSound = (file: string, volume: number): void => {
  const audio = new Audio(`sounds/${encodeURIComponent(file)}`)
  audio.volume = Math.max(0, Math.min(1, volume / 100))
  audio.play().catch((error: unknown) => {
    window.__accSend?.(JSON.stringify({ type: 'trace', message: `sound ${file} did not play: ${String(error)}` }))
  })
}

const install = (): void => {
  if (typeof window.acquireVsCodeApi !== 'function') return

  const vscode = window.acquireVsCodeApi()

  window.__accSend = (payload: string) => vscode.postMessage(payload)
  // VSCode's webview sits in a real window, so the browser's own clipboard reaches the system one,
  // images included: the bridge built for JetBrains' windowless browser would only lose those.
  window.__accNativeClipboard = true

  window.addEventListener('message', (event: MessageEvent) => {
    // Not a panel message: the extension asking for one of the alert sounds (public/sounds).
    const data = event.data as { codesideSound?: unknown; volume?: unknown } | null
    if (data && typeof data === 'object' && typeof data.codesideSound === 'string') {
      playSound(data.codesideSound, typeof data.volume === 'number' ? data.volume : 100)
      return
    }
    // The extension sends either one message or a batch, exactly as the original shell did.
    window.__accReceive?.(event.data)
  })

  window.dispatchEvent(new Event('acc:ready'))
}

install()

export {}
