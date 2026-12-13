import { describe, expect, it } from 'vitest'
import { pageHtml } from './PageHtml'

/** webview/dist/index.html as Vite writes it. */
const BUILT = `<!doctype html>
<html lang="en">
  <head>
    <meta charset="UTF-8" />
    <title>Codeside</title>
    <script type="module" crossorigin src="./assets/index-B1cHckyP.js"></script>
    <link rel="stylesheet" crossorigin href="./assets/index-Cks5oNNp.css">
  </head>
  <body>
    <div id="root"></div>
  </body>
</html>`

const SOURCE = 'https://file+.vscode-resource.vscode-cdn.net'
const BASE = `${SOURCE}/ext/webview/dist/`

describe('pageHtml', () => {
  const page = pageHtml(BUILT, BASE, SOURCE)
  const head = page.slice(page.indexOf('<head>'), page.indexOf('</head>'))

  it('resolves the relative paths against the build folder, before anything else in the head', () => {
    expect(head.indexOf(`<base href="${BASE}">`)).toBeGreaterThan(0)
    expect(head.indexOf('<base')).toBeLessThan(head.indexOf('<script'))
  })

  it('lets in only the files of the webview, and nothing from the network', () => {
    const csp = /<meta http-equiv="Content-Security-Policy" content="([^"]+)">/.exec(head)?.[1] ?? ''
    expect(csp.split('; ')).toEqual([
      `default-src 'none'`,
      `script-src ${SOURCE}`,
      `style-src ${SOURCE} 'unsafe-inline'`,
      `font-src ${SOURCE}`,
      `img-src ${SOURCE} data: blob:`,
      `media-src ${SOURCE} data: blob:`,
      `connect-src ${SOURCE}`,
    ])
  })

  it('undoes the side padding and asks for no CORS', () => {
    expect(head).toContain('<style>body { padding: 0; }</style>')
    expect(page).not.toContain('crossorigin')
    expect(page).toContain('<script type="module" src="./assets/index-B1cHckyP.js"></script>')
  })
})
