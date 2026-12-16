# Codeside

**Claude Code, in a real chat panel.** Talk to the agent in tabs, read its work as clean cards instead of a
scrolling terminal, and answer its questions with a click.

> Independent modified version of [Amazing Claude Code GUI](https://github.com/crmapache/amazing-claude-code)
> by Maksim Zolotoi, ported from JetBrains to VSCode. Not the original project.

<p align="center">
  <img src="media/screenshots/turn.png" width="380" alt="A turn in progress: edits, a running command and the task list">
</p>

## Why Codeside

- **See what the agent does.** Every edit is a diff, every command a card with its output, every plan a list
  you can read before it runs.
- **Stay in charge.** Permission requests, plans and questions arrive as cards: allow once, always allow,
  approve the plan or keep planning, pick an answer.
- **Never lose a thread.** Tabs that survive restarts, past conversations a click away, forks from any message,
  rewind - code included.
- **Undo with confidence.** Put back a turn's changes file by file, or open them in VSCode's own diff.

## Plans, permissions and questions

<p align="center">
  <img src="media/screenshots/plan.png" width="260" alt="A plan awaiting approval">
  <img src="media/screenshots/permission.png" width="260" alt="A permission request">
  <img src="media/screenshots/question.png" width="260" alt="A question with options">
</p>

## Subagents and a queue for what comes next

Watch subagents work side by side, and line up your next messages while the agent is still busy.

<p align="center">
  <img src="media/screenshots/subagents.png" width="300" alt="Subagents running in parallel">
  <img src="media/screenshots/composer.png" width="300" alt="The input field with queued messages">
</p>

## Everything else you need

- slash commands, skills and `@` files, with suggestions as you type;
- the open file and your selection travel with each message; paste screenshots, drop files from the explorer;
- **Fix with Codeside** on any error or warning, and terminal selections sent to the chat;
- model, effort and mode per tab, fast mode, plan usage and context window at a glance;
- `!command` in your shell, `/btw` side questions, search across all your conversations;
- MCP servers, plugins and Claude Code's `/config`, without leaving the panel;
- several Claude accounts, with automatic carry-on after a usage limit;
- scenarios: multi-step runs judged by a second Claude, queued or scheduled;
- sound alerts and a status bar item when the agent waits for you;
- ten languages, and the editor's own theme and font.

## Statistics and achievements

<p align="center">
  <img src="media/screenshots/stats.png" width="300" alt="The statistics tab">
  <img src="media/screenshots/achievements.png" width="300" alt="The achievements screen">
</p>

## Getting started

1. Install the [Claude Code CLI](https://docs.anthropic.com/en/docs/claude-code) and sign in once in a terminal.
2. Click the Codeside icon (a speech bubble) in the activity bar.

Requires VSCode 1.95+. If `claude` is not on your PATH, set `codeside.claudePath`.

## Support

Found a bug or missing something? [Open an issue](https://github.com/GuillaumePiers/codeside-claude-code/issues).
Codeside is useful to you? Leave a [review](https://marketplace.visualstudio.com/items?itemName=GuillaumePierson.codeside&ssr=false#review-details),
a [star on GitHub](https://github.com/GuillaumePiers/codeside-claude-code), or a [tip on Ko-fi](https://ko-fi.com/guillaumepiers).

## License

Elastic License 2.0, inherited from the original project. See [LICENSE](LICENSE) and [NOTICE.md](NOTICE.md).
