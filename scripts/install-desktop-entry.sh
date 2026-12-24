#!/usr/bin/env bash
# Installs a launcher for MateIDE so GNOME/KDE show the app icon in the dock and alt-tab.
# On Linux the shell takes the icon from a .desktop file matched by window class, not from Electron's `icon` option.
# User-level only (~/.local/share/applications); remove that file to undo it.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
# The desktop launcher does not load ~/.bashrc, so nvm-managed node/npm would not be found: pin the folder of the node used now.
NODE_BIN="$(dirname "$(command -v node)")"
LOG="${XDG_CACHE_HOME:-$HOME/.cache}/mateide.log"
mkdir -p "$(dirname "$LOG")"
DIR="${XDG_DATA_HOME:-$HOME/.local/share}/applications"
mkdir -p "$DIR"

cat > "$DIR/mateide.desktop" <<DESKTOP
[Desktop Entry]
Type=Application
Name=MateIDE
Comment=IDE for MateLabs projects
Exec=bash -c 'cd "$ROOT" && PATH="$NODE_BIN:\$PATH" npm run dev:nosandbox >> "$LOG" 2>&1'
Icon=$ROOT/resources/icon.png
Terminal=false
Categories=Development;
StartupWMClass=mateide
DESKTOP

command -v update-desktop-database >/dev/null 2>&1 && update-desktop-database "$DIR" || true
echo "Installed $DIR/mateide.desktop"
