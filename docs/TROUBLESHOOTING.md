# Troubleshooting

**English** · [Castellano](./TROUBLESHOOTING.es.md)

Problems of the installed app. For problems running from source, see the [README](../README.md#troubleshooting).

## Linux: the AppImage says the sandbox is not available

Ubuntu 23.10 and later restrict unprivileged user namespaces, which Chromium's sandbox needs inside an AppImage. **Install the `.deb` instead**: it ships an AppArmor profile and runs sandboxed. "Continue without sandbox" works but reduces isolation.

## Linux: the AppImage does not start

Install FUSE 2 (`sudo apt install libfuse2t64`) or run it with `--appimage-extract-and-run`.

## `claude`, `gh`, `git` or `node` "not found"

MateIDE reads the `PATH` of your login shell (macOS and Linux) and also looks in the usual install folders. Check that the command works in a new terminal, then open **Health → Check again**. On Windows, restart MateIDE after installing a tool.

## The terminal does not open

Note the message shown in the terminal panel. On macOS make sure you installed the build that matches your processor. On Windows the terminal uses PowerShell. Report it with your OS version.

## Windows: stopping a session does not work

Known limitation: stop it with Ctrl+C in its terminal.

## Logs

Start MateIDE from a terminal to see its messages (`mateide` after the `.deb`). Remove secrets and private data before attaching anything to an [issue](https://github.com/maxirossi/mateide/issues).
