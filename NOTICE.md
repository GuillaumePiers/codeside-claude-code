# Notice

Codeside is an independent modified version of
**Amazing Claude Code GUI** by Maksim Zolotoi
(https://github.com/crmapache/amazing-claude-code). It is not the original
project and is not endorsed by its author.

The original software is licensed under the Elastic License 2.0 (see LICENSE),
whose copyright and license notices are kept unchanged. The interface in
`webview/` comes from the original project; the changes made for VSCode are:

- `webview/src/vscodeHost.ts` (new): connects the interface to a VSCode webview, plays alert sounds
  (Web Audio, unlocked by the first press or key in the panel),
  marks the page's clipboard as native and scales the page from the panel's text size (CSS `zoom`, where
  the JetBrains shell used its browser's zoom). Under that zoom it gives the page CSS pixels where the
  browser answers in screen pixels (rectangles, pointer positions, window size, points looked up, `@media`
  lengths and `matchMedia`), as a browser's zoom would.
- `webview/public/sounds/` (added): the alert sounds, served with the page.
- `webview/src/bridge.ts`: loads the file above; declares the native-clipboard mark.
- `webview/src/clipboard.ts`: the Linux clipboard bridge stays off where the host marks its clipboard as
  native (VSCode).
- `webview/index.html`, `webview/package.json`: page title and package name.
- `webview/src/components/Splash.tsx`: Codeside name and mark instead of the original logo.
- `webview/src/components/SideMenu.tsx`: the original author's advertisement card removed; the rows of
  screens not ported yet (remote access, voice input, usage statistics) hidden.
- `webview/src/components/thanksLinks.ts`, `Thanks.tsx`, `Feedback.tsx` and their tests: the original
  author's GitHub, review and tip pages removed; the star and the feedback screen lead to Codeside's GitHub
  (repository and issues), the review to its Visual Studio Marketplace page, the tip to its author's Ko-fi.
- `webview/src/i18n/*.ts`, `webview/src/stats/poster.ts` and its test: product name, share text and the name
  of the saved pictures; feedback and thanks texts without the author's pages; the menu footer keeps the
  credit "based on Amazing Claude Code GUI by Maksim Zolotoi".
- `webview/src/components/VoiceInput.tsx`: the voice input link says `utm_source=codeside`.
- `webview/src/harness/scenarios/system.ts`, `webview/src/harness/player.ts`, `webview/src/scenarios/runs.test.ts`:
  sample project names, paths and links no longer carry the original product name.
- `webview/src/feed/pictureFormats.test.ts`, `webview/src/mobile/projects.test.ts`,
  `webview/src/stats/catalogue.test.ts`: tests that compared the interface with the original Kotlin
  sources removed, since those sources are not part of this project.
- `webview/src/components/Thanks.test.ts`: share text test follows the new share text.
- `webview/src/components/items/ChangesRow.tsx` and its new test, `webview/src/hooks/useOpenFile.ts`,
  `webview/src/App.tsx`, `webview/src/protocol.ts`, `webview/src/i18n/*.ts`: a button on each row of a
  turn's changed files opens the file in VSCode's diff against what it read before the turn (`openDiff`).
- `webview/src/App.tsx`, `webview/src/protocol.ts`: a `fieldText` message adds text to the input field of the
  tab on screen (the problems VSCode reports, from "Fix with Codeside").
- `webview/src/feed/usage.ts` and its test: the usage rings tolerate 10 points ahead of the even pace before
  changing colour, so a little use at the start of a window stays green.
- `webview/src/components/composerDom.ts`, `Composer.tsx`, `Header.tsx`, `webview/src/i18n/*.ts`: the hint
  on a folded paste's pencil and the label of a tab's close button, left in English, are translated.
- `webview/src/shellWords.ts` (added) and its test, `webview/src/components/items/Rows.tsx`, `Mcp.tsx`,
  `Plugins.tsx`, `Search.tsx`, `scenarios/NewScenarioForm.tsx`, `webview/src/feed/improve.ts`,
  `webview/src/i18n/*.ts`: the errors and outcomes the extension sends as codes (`CODESIDE|<code>|<argument>`)
  are worded in the panel's language, the prompt improver's and a refused model switch included; the AI
  search's and the scenario writer's own errors as well, and the note on a turn VSCode was closed on.
- `webview/src/stats/catalogue.ts`, `achievements.ts`, `compute.ts`, `format.ts`, `poster.ts` and their tests,
  `webview/src/components/stats/*.tsx`, `webview/src/App.tsx`, `webview/src/i18n/*.ts`: the statistics tab and
  its achievements, in English only in the original, are translated (words in `stats` of the dictionaries,
  dates and weekdays by the browser in the panel's language).
- `webview/vite.config.ts`, `webview/remote.html`, `webview/mobile.html`: the remote page is no longer built
  (remote access is not ported), and the pages' titles name Codeside instead of the original product.

The VSCode extension in `src/` is new code replacing the original Kotlin
JetBrains shell.

The names "Amazing Claude Code" and "Amazing Claude Code GUI", the original
logo and plugin ID are not used by this project (see the original TRADEMARK.md).

Claude and Claude Code are trademarks of Anthropic. This project is not
affiliated with, endorsed by, or sponsored by Anthropic.
