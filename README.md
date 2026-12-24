# MateIDE

**English** · [Castellano](README.es.md)

**A project by [MateLabs](https://matelabs.site).**

A desktop IDE (Electron + React + TypeScript) built around Claude Code: integrated terminal, files, git branches, GitHub, notes and Claude Code agents.

> Version 0.1.0, early development. The interface is available in Spanish (default) and English.

## Getting started

```bash
npm install
npm run dev            # on Linux without the Chromium sandbox: npm run dev:nosandbox
npm run typecheck
npm run build
```

`node-pty` is a native module: `npm install` rebuilds it for Electron (`postinstall`) and needs `python3`, `make` and `g++`. To rebuild it again: `npm run rebuild:native`. On Linux, `npm run install:desktop` creates a desktop launcher.

The AI features use your own `claude` CLI, and the GitHub features use `gh`.

## Features

- **Files:** repository tree (respects `.gitignore`, hides credential files), preview and pinned tabs, `Ctrl+P` to search.
- **Terminal:** real shells (node-pty + xterm.js) in a bottom or side panel, with tabs and splits. `` Ctrl+` `` shows or hides it. Command suggestions and an `@` launcher for agents and `npm` scripts. Claude tabs resume their conversation when the app reopens.
- **Git and branches:** repository status, branch picker (checkout, or a read-only view that leaves your folder untouched), fast-forward from the remote, worktrees.
- **GitHub:** your PRs and those waiting for your review (through `gh`), details and diff, approve and merge.
- **Notes:** snippets saved from any screen or the terminal, stored in local SQLite, optionally marked private.
- **Agents:** lists MateIDE's four agents (`mate-help`, `mate-backend`, `mate-frontend`, `mate-test`) and the repository's own, and runs them with `claude --agent <name>`. Inside Claude Code, `@@` offers the repository's agents.
- **Mission Control:** what is running, what is waiting for an answer, errors and recent activity.
- **Decision Center:** pending agent questions and manual decisions, with priority, snoozing and drafts. Sending an answer to the terminal is opt-in.
- **Notifications:** status bar bell, system notifications, focus and do-not-disturb modes, per-repository preferences.
- **Workspaces:** cards on top of git worktrees: adopt, create, repair, diagnose before cleaning up, archive.
- **Flows and Live Tasks:** Claude Code sessions with their agent graph, timeline and live state.
- **Token usage and prompt history:** read from Claude Code's local transcripts.
- **Assistant, Memory, Catalog and Health:** read-only chat about the repository, Claude Code's project memory, the skills, commands and hooks the repository defines, and a configuration check.
- **Diagrams:** code and architecture maps built by static analysis, with evidence for every node and edge. Semantic analysis covers JavaScript and TypeScript only.
- **Database:** schema reconstructed statically from SQL migrations and `schema.prisma`. It never connects to a database.

The [Spanish README](README.es.md) describes each module and its limits in detail.

## Guarantees

- MateIDE calls no model API itself: AI always goes through your `claude` CLI.
- It only reads your repository, with explicit exceptions: switching branches (checkout or worktree), fast-forward pulls, and the actions you trigger yourself (such as installing the MateIDE agents into `.claude/agents/`).

## Project layout

- `src/main/`: main process (window, IPC, terminal, git, GitHub, notes).
- `src/preload/index.ts`: exposes `window.mate`.
- `src/renderer/`: React interface.
- `src/shared.ts`: shared types.

## Tests

Each module has its own script: `npm run test:<name>`, where `<name>` is `notes`, `observe`, `attention`, `mission`, `decisions`, `notifications`, `prompts`, `workspaces`, `zoom`, `diagrams` or `database`.

## License

[MIT](LICENSE)
