# Installing MateIDE

**English** · [Castellano](./INSTALLATION.es.md)

The installers need no Node.js, npm, Python or compiler. MateIDE is in **alpha**.

Download the files from the [Download section of the README](../README.md#download). To build it yourself, [run it from source](../README.md#before-you-start).

Windows and macOS builds are experimental. The examples use version 0.1.0-alpha.3.

## Verify the download

Download `SHA256SUMS.txt` into the same folder.

```bash
sha256sum --ignore-missing -c SHA256SUMS.txt      # Linux
shasum -a 256 --ignore-missing -c SHA256SUMS.txt  # macOS
```

```powershell
Get-FileHash .\MateIDE-0.1.0-alpha.3-windows-x64-setup.exe -Algorithm SHA256
# compare with the line of that file in SHA256SUMS.txt
```

## Linux (x64)

**Debian / Ubuntu (recommended)** — runs with the Chromium sandbox and adds MateIDE to the applications menu.

```bash
sudo apt install ./MateIDE-0.1.0-alpha.3-linux-x64.deb
```

Remove it with `sudo apt remove mateide`.

**AppImage** — no installation.

```bash
chmod +x MateIDE-0.1.0-alpha.3-linux-x64.AppImage
./MateIDE-0.1.0-alpha.3-linux-x64.AppImage
```

It may need FUSE 2 (`sudo apt install libfuse2t64`, or `libfuse2` on older releases). On systems that restrict user namespaces it asks before starting without the sandbox; see [Troubleshooting](./TROUBLESHOOTING.md).

## Opening a folder

Drag it onto the MateIDE window, or from a terminal:

```bash
matecode ~/projects/my-repo   # or `matecode .`
```

The `.deb` includes `matecode`. When running from source, install it with `npm run build && npm run install:cli`. With the AppImage, Windows or macOS, pass the folder to the MateIDE executable.

## Windows (x64)

Run `MateIDE-…-windows-x64-setup.exe`. It installs for your user and lets you choose the folder. The installer is not signed: SmartScreen shows "Windows protected your PC". If you downloaded it from this repository and the checksum matches, choose **More info → Run anyway**. Do not turn SmartScreen off.

## macOS

Use `macos-arm64` on Apple Silicon (M1 and later) and `macos-x64` on Intel. Open the `.dmg` and drag MateIDE to **Applications**. The app is not notarized, so the first launch is blocked. Open **System Settings → Privacy & Security** and choose **Open Anyway** for MateIDE. Do not disable Gatekeeper.

## External tools

MateIDE starts without them; the **Health** section says which ones are missing and how to install them.

| Tool | Needed for |
| --- | --- |
| [Git](https://git-scm.com/downloads) | Repositories, branches, worktrees |
| [Claude Code](https://code.claude.com/docs/en/setup) | Agents, assistant, AI explanations |
| [GitHub CLI](https://cli.github.com/) (`gh auth login`) | Pull requests |
| [Node.js + npm](https://nodejs.org/) | Only your repository's npm scripts |

MateIDE never installs them and ships no credentials.

## Updates

MateIDE tells you when there is a new version and installs it if you accept (AppImage, `.deb` and Windows; the `.deb` asks for your password). On macOS it opens the download page. You can check by hand or turn the notice off under **Help**. 0.1.0-alpha.1 does not update itself: download the next one by hand.

## Your data

Notes and settings live outside the installation and are kept when you update or uninstall: `~/.config/MateIDE` (Linux), `%APPDATA%\MateIDE` (Windows), `~/Library/Application Support/MateIDE` (macOS).
