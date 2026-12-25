# MateIDE

**English** · [Castellano](./README.es.md)

MateIDE is a desktop IDE for working with Claude Code. Follow several sessions, see which agent needs an answer, and review changes alongside your terminal and Git worktrees.

[Download](#download) · **From source:** [Linux](#linux) · [macOS](#macos) · [Windows](#windows) · [First run](#first-run) · [Troubleshooting](#troubleshooting) · [Contributing](#contributing)

Early development · Spanish (default) and English interface · [MIT](./LICENSE) · [MateLabs](https://matelabs.site/)

## Download

MateIDE is in **alpha** (0.1.0-alpha.2). Installers need no Node.js, npm, Python or compiler.

| System | Download |
| --- | --- |
| Linux x64 | [`.deb`](https://github.com/maxirossi/mateide/releases/download/v0.1.0-alpha.2/MateIDE-0.1.0-alpha.2-linux-x64.deb) (recommended) · [AppImage](https://github.com/maxirossi/mateide/releases/download/v0.1.0-alpha.2/MateIDE-0.1.0-alpha.2-linux-x64.AppImage) |
| Windows x64 (experimental) | [setup `.exe`](https://github.com/maxirossi/mateide/releases/download/v0.1.0-alpha.2/MateIDE-0.1.0-alpha.2-windows-x64-setup.exe) |
| macOS Intel (experimental) | [`.dmg`](https://github.com/maxirossi/mateide/releases/download/v0.1.0-alpha.2/MateIDE-0.1.0-alpha.2-macos-x64.dmg) |
| macOS Apple Silicon (experimental) | [`.dmg`](https://github.com/maxirossi/mateide/releases/download/v0.1.0-alpha.2/MateIDE-0.1.0-alpha.2-macos-arm64.dmg) |

[SHA256SUMS.txt](https://github.com/maxirossi/mateide/releases/download/v0.1.0-alpha.2/SHA256SUMS.txt) · The installers are not signed with a commercial certificate, so Windows and macOS will warn on first launch.

- **Install it:** [installation guide](./docs/INSTALLATION.md) · [troubleshooting](./docs/TROUBLESHOOTING.md) · [changelog](./CHANGELOG.md)
- **Run or modify the code:** [from source](#before-you-start), below.
- **Optional:** [Claude Code](https://code.claude.com/docs/en/setup) for agents and the assistant.
- **Optional:** [GitHub CLI](https://cli.github.com/) for pull requests.

## Before you start

These instructions start the Electron app in development mode. Choose your OS below and follow only that section. You can try the file browser and terminal before setting up Claude Code or GitHub.

Install [Node.js LTS with npm](https://nodejs.org/en/download) and reopen your terminal. The integrated terminal uses `node-pty`, a native module that `npm install` rebuilds for Electron. That is why you need Python and C++ build tools.

~~~text
node --version
npm --version
~~~

> The macOS and Windows steps follow the [native build requirements](https://github.com/nodejs/node-gyp#installation). End-to-end compatibility with MateIDE on those systems is unverified.

## Linux

On **Ubuntu or Debian**, open a terminal in your desktop session and install Git and the compiler toolchain.

~~~bash
sudo apt update
sudo apt install git python3 build-essential
~~~

On **Fedora**, use this command instead.

~~~bash
sudo dnf install git python3 make gcc-c++
~~~

On either distribution, run the following as your regular user.

~~~bash
git clone https://github.com/maxirossi/mateide.git
cd mateide
npm install
npm run dev
~~~

Optional desktop shortcut — after closing the app, run this from the repository root.

~~~bash
npm run install:desktop
~~~

## macOS

Open Terminal and install the Xcode Command Line Tools for Git, Clang and Make. Skip this step if they are already installed.

~~~bash
xcode-select --install
~~~

Wait for installation to finish. Check `python3 --version`. If it fails, install [Python 3 for macOS](https://www.python.org/downloads/macos/). Then start MateIDE.

~~~bash
git clone https://github.com/maxirossi/mateide.git
cd mateide
npm install
npm run dev
~~~

## Windows

1. Install [Git for Windows](https://git-scm.com/download/win) and [Python 3](https://www.python.org/downloads/windows/). Make Python available on your PATH.
2. Install [Visual Studio Build Tools](https://visualstudio.microsoft.com/downloads/#build-tools-for-visual-studio-2022). Select **Desktop development with C++**, including MSVC and the Windows SDK.
3. Open a new **PowerShell** window. Check `git --version` and `python --version`, then run these commands.

~~~powershell
git clone https://github.com/maxirossi/mateide.git
cd mateide
npm install
npm run dev
~~~

## First run

1. Wait for the MateIDE window to open. Keep the terminal that started it open.
2. Open a local Git repository you trust. Try the file search with **Ctrl+P** or browse the file tree.
3. Open the integrated terminal and run `git status`. Check that you see the expected branch.
4. To start again later, open a terminal in the cloned `mateide` folder and run `npm run dev`.

### Optional integrations

**Claude Code** — Follow the [setup guide for your OS](https://code.claude.com/docs/en/setup). Run `claude --version`, then `claude` in a trusted project and complete sign-in if prompted. MateIDE uses your local CLI for AI requests. It does not call a model API directly.

**GitHub** — Install [GitHub CLI](https://cli.github.com/) to view and review pull requests. If you are already signed in, skip the first command.

~~~text
gh auth login
gh auth status
~~~

Restart MateIDE after installing either CLI so the app picks up your updated PATH.

## Working in MateIDE

- **Terminal and files** — Split shells across tabs, pin file previews and type `@` to find agents or npm scripts.
- **Agents** — Use `mate-help`, `mate-backend`, `mate-frontend`, `mate-test` or your repository’s agents. Inside Claude Code, type `@@` to see project agents.
- **Mission Control and Decision Center** — Track active sessions, errors and pending questions. Draft or snooze a reply before choosing whether to send it to the terminal.
- **Flows and Live Tasks** — Inspect the agent graph and session timeline. Review prompts and token usage from local Claude Code transcripts.
- **Git and GitHub** — Inspect a branch without switching, organize worktrees into workspaces, compare diffs and review pull requests.
- **Notes and project context** — Save snippets in local SQLite, inspect project memory, browse skills and hooks, and check configuration.
- **Diagrams and database** — Explore code relationships and infer schemas from SQL migrations or `schema.prisma` without connecting to the database. Semantic code analysis covers JavaScript and TypeScript.

> Switching branches, pulling changes, creating worktrees and installing agents in `.claude/agents/` can modify the repository. Terminal commands and agents run with your user permissions.

## Troubleshooting

| Symptom | What to try |
| --- | --- |
| `node-gyp` cannot find Python or a compiler | Check the prerequisites for your OS, reopen the terminal and rerun `npm install`. |
| `NODE_MODULE_VERSION` mismatch after an update | Close MateIDE, run `npm run rebuild:native` in its root folder and restart with `npm run dev`. |
| Windows reports `MSB8040` | In Visual Studio Installer, select **Modify → Individual components** and install the [Spectre libraries](https://github.com/microsoft/node-pty#windows) matching your compiler and architecture. |
| PowerShell blocks `npm.ps1` | Use `npm.cmd install` and `npm.cmd run dev`. |
| Linux reports a Chromium sandbox error | Check your distribution’s user namespace policy. Avoid disabling the sandbox for normal use. |
| `claude` or `gh` is missing | Check the command in the same shell that starts MateIDE. Reopen the shell after changing PATH. |

## Contributing

Your contribution is welcome: code, bug reports, ideas and documentation all help.

1. **Pick something.** [Open an issue](https://github.com/maxirossi/mateide/issues) to report a bug or to discuss an idea before building it.
2. **Fork and run.** [Fork the repository](https://github.com/maxirossi/mateide/fork), clone your fork and follow the steps for your OS above.
3. **Make your change** on a branch. Keep it focused on one thing.
4. **Check it.** Run `npm run typecheck`, `npm run build` and the tests of the modules you touched (see [Development](#development)).
5. **Open a pull request** that explains what changes, why, and how you tried it.

The interface is in Spanish and English. The Spanish text is the translation key, so new text needs its English entry in `src/i18n/en/`.

## Development

Run these checks from the MateIDE repository. `npm test` runs every module.

~~~bash
npm run typecheck
npm run build
npm test
~~~

Use `npm run` to list all scripts. Module tests follow the pattern `npm run test:<name>` (`notes`, `observe`, `attention`, `mission`, `decisions`, `notifications`, `prompts`, `workspaces`, `zoom`, `diagrams`, `database`, `env`, `release`). Packaging and releases: [docs/RELEASE.md](./docs/RELEASE.md).

- `src/main/` — Electron main process, IPC and system integrations.
- `src/preload/index.ts` — Bridge to `window.mate`.
- `src/renderer/` — React interface.
- `src/shared.ts` — Shared TypeScript types.

[Report an issue](https://github.com/maxirossi/mateide/issues) with your OS, Node.js version, failing command and error message. Remove secrets and private project data first.

## License

[MIT](./LICENSE) · [MateLabs](https://matelabs.site/)
