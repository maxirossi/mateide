#!/usr/bin/env bash
# Installs `matecode [folder]` for MateIDE run from source, into ~/.local/bin. Remove that file to undo it.
# The .deb package brings its own `matecode`.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
# The last line only: the electron package may print a download notice first.
ELECTRON="$(cd "$ROOT" && node -p 'require("electron")' | tail -n 1)"
[ -x "$ELECTRON" ] || { echo "No Electron binary found: run npm install in $ROOT" >&2; exit 1; }
DIR="$HOME/.local/bin"
mkdir -p "$DIR"

# Same as the desktop launcher: from source on Linux, Chromium's sandbox helper is not set up.
FLAGS=""
[ "$(uname)" = "Linux" ] && FLAGS="--no-sandbox"

cat > "$DIR/matecode" <<CLI
#!/bin/sh
# Opens a folder in MateIDE (built from $ROOT).
dir="\${1:-.}"
[ -d "\$dir" ] || { echo "matecode: no existe la carpeta: \$dir" >&2; exit 1; }
dir="\$(cd "\$dir" && pwd)"
[ -f "$ROOT/out/main/index.js" ] || { echo "matecode: falta compilar: npm run build en $ROOT" >&2; exit 1; }
# A terminal inside another Electron app may export this, which would start Electron as plain Node.
unset ELECTRON_RUN_AS_NODE
nohup "$ELECTRON" "$ROOT" $FLAGS "\$dir" >/dev/null 2>&1 &
CLI
chmod +x "$DIR/matecode"
echo "Installed $DIR/matecode"
