# Codeside

_A chat GUI for Claude Code, in VSCode._

> **Independent modified version** of [Amazing Claude Code GUI](https://github.com/crmapache/amazing-claude-code)
> by Maksim Zolotoi, ported from JetBrains to VSCode. Not the original project. See [NOTICE.md](https://github.com/GuillaumePiers/codeside-claude-code/blob/main/NOTICE.md).

A chat panel for the Claude Code CLI: a real conversation with an input field and parsed output, instead of a
terminal session. Work in progress.

<p align="center">
  <img src="../media/screenshots/turn.png" width="380" alt="A turn in progress: edits, a running command and the task list">
</p>

## Install

1. Install the [`claude` CLI](https://docs.anthropic.com/en/docs/claude-code) and sign in once in a terminal.
2. Install Codeside from the
   [Visual Studio Marketplace](https://marketplace.visualstudio.com/items?itemName=GuillaumePierson.codeside):
   search for **Codeside** in VSCode's **Extensions** view, or run:
   ```bash
   code --install-extension GuillaumePierson.codeside
   ```
3. Click the Codeside icon (a speech bubble) in the activity bar.

Without the Marketplace, download the `.vsix` of the
[latest release](https://github.com/GuillaumePiers/codeside-claude-code/releases/latest), then in the
**Extensions** view use the `...` menu, **Install from VSIX...**, or run
`code --install-extension codeside-<version>.vsix`.

Requires VSCode 1.95+. If `claude` is not on your PATH, set `codeside.claudePath`.

## What it does

- tabs of conversations, with the agent's answers, tool calls and diffs; permission requests, plan approvals
  and questions answered in the panel;
- past conversations from the CLI's history, forks, rewind (code included), and a turn's changes put back
  file by file or compared in VSCode's diff;
- slash commands, skills, `@` files, pasted screenshots, the open file and selection sent along;
- model list, fast mode, plan usage and context window read from the CLI; several Claude accounts;
- message queue, `!command`, `/btw` side questions, search across conversations, sound alerts, status bar;
- MCP servers, plugins, Claude Code's `/config`, statistics and achievements, scenarios;
- the interface in ten languages, following VSCode's theme, language and editor font.

## Screenshots

<p align="center">
  <img src="../media/screenshots/plan.png" width="260" alt="A plan awaiting approval">
  <img src="../media/screenshots/permission.png" width="260" alt="A permission request">
  <img src="../media/screenshots/question.png" width="260" alt="A question with options">
</p>
<p align="center">
  <img src="../media/screenshots/subagents.png" width="260" alt="Subagents running in parallel">
  <img src="../media/screenshots/composer.png" width="260" alt="The input field with queued messages">
  <img src="../media/screenshots/stats.png" width="260" alt="The statistics tab">
</p>

## Build from source

Requirements: Node.js 20+, pnpm 10+, VSCode 1.95+.

```bash
pnpm install
pnpm build      # or press F5 in VSCode to run the extension in a second window
pnpm package    # codeside-<version>.vsix
pnpm test && pnpm --filter ./webview test
```

## Contributing

Issues are welcome [here](https://github.com/GuillaumePiers/codeside-claude-code/issues). This repository is a
copy of the GitLab one, where development happens: pull requests are welcome too and are carried over by hand.

## Support

If Codeside is useful to you: a star on [GitHub](https://github.com/GuillaumePiers/codeside-claude-code), a
review on the [Visual Studio Marketplace](https://marketplace.visualstudio.com/items?itemName=GuillaumePierson.codeside&ssr=false#review-details),
or a tip on [Ko-fi](https://ko-fi.com/guillaumepiers). The heart in the panel leads to the same places.

## License

Elastic License 2.0, inherited from the original project. See [LICENSE](https://github.com/GuillaumePiers/codeside-claude-code/blob/main/LICENSE).
