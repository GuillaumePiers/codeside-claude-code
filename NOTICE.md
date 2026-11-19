# Notice

Lookout for Claude Code is an independent modified version of
**Amazing Claude Code GUI** by Maksim Zolotoi
(https://github.com/crmapache/amazing-claude-code). It is not the original
project and is not endorsed by its author.

The original software is licensed under the Elastic License 2.0 (see LICENSE),
whose copyright and license notices are kept unchanged. The interface in
`webview/` comes from the original project; the changes made for VSCode are:

- `webview/src/vscodeHost.ts` (new): connects the interface to a VSCode webview.
- `webview/src/bridge.ts`: loads the file above.
- `webview/index.html`, `webview/package.json`: page title and package name.

The VSCode extension in `src/` is new code replacing the original Kotlin
JetBrains shell.

The names "Amazing Claude Code" and "Amazing Claude Code GUI", the original
logo and plugin ID are not used by this project (see the original TRADEMARK.md).

Claude and Claude Code are trademarks of Anthropic. This project is not
affiliated with, endorsed by, or sponsored by Anthropic.
