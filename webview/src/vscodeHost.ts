/**
 * CC Panel: the VSCode side of the bridge.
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

const install = (): void => {
  if (typeof window.acquireVsCodeApi !== 'function') return

  const vscode = window.acquireVsCodeApi()

  window.__accSend = (payload: string) => vscode.postMessage(payload)

  window.addEventListener('message', (event: MessageEvent) => {
    // The extension sends either one message or a batch, exactly as the original shell did.
    window.__accReceive?.(event.data)
  })

  window.dispatchEvent(new Event('acc:ready'))
}

install()

export {}
