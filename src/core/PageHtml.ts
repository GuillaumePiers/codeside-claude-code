/**
 * The built page (webview/dist/index.html) made ready for a VSCode webview: every relative path resolves against
 * the build folder ([base]), a strict Content Security Policy lets in only the files of [cspSource], and the 20px
 * side padding of VSCode's default webview styles is undone.
 */
export const pageHtml = (index: string, base: string, cspSource: string): string => {
  const csp = [
    `default-src 'none'`,
    `script-src ${cspSource}`,
    `style-src ${cspSource} 'unsafe-inline'`,
    `font-src ${cspSource}`,
    `img-src ${cspSource} data: blob:`,
    `media-src ${cspSource} data: blob:`,
    `connect-src ${cspSource}`,
  ].join('; ')
  return (
    index
      .replace('<head>', `<head>\n    <base href="${base}">\n    <meta http-equiv="Content-Security-Policy" content="${csp}">\n    <style>body { padding: 0; }</style>`)
      // VSCode serves webview files without CORS headers; module scripts must not ask for them.
      .replace(/ crossorigin/g, '')
  )
}
