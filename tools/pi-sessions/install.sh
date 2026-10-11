#!/bin/sh
# Idempotently install the pi-sessions local web UI.
#
#   tools/pi-sessions/install.sh [--no-service] [--bin-dir DIR] [--port N]
#
# What it does:
#   1. Symlinks pi-sessions.py to <bin-dir>/pi-sessions (default ~/bin).
#   2. Writes and enables a systemd --user unit so the UI is always available.
#
# Safe to re-run. The script itself is never copied — the repo stays the single
# source of truth and the bin entry is just a symlink.
#
# This is a standalone tool, not a skill: pi never runs it. The /pi-sessions
# extension (extensions/pi-sessions.ts) starts the service and opens the page.
set -eu

SCRIPT_DIR=$(CDPATH= cd -- "$(dirname -- "$0")" && pwd)
SOURCE="$SCRIPT_DIR/pi-sessions.py"

BIN_DIR=${HOME}/bin
PORT=8787
SERVICE=1

while [ $# -gt 0 ]; do
  case "$1" in
    --no-service) SERVICE=0 ;;
    --bin-dir) shift; BIN_DIR=$1 ;;
    --port) shift; PORT=$1 ;;
    -h|--help)
      echo "usage: $0 [--no-service] [--bin-dir DIR] [--port N]"
      exit 0
      ;;
    *) echo "unknown option: $1" >&2; exit 2 ;;
  esac
  shift
done

[ -x "$SOURCE" ] || chmod +x "$SOURCE"

# --------------------------------------------------------------------------- #
# 1. symlink the launcher
# --------------------------------------------------------------------------- #
mkdir -p "$BIN_DIR"
LINK="$BIN_DIR/pi-sessions"
if [ -e "$LINK" ] && [ ! -L "$LINK" ]; then
  echo "warning: $LINK exists and is not a symlink; leaving it alone" >&2
else
  ln -sf "$SOURCE" "$LINK"
fi
echo "pi-sessions installed"
echo "  launcher : $LINK -> $SOURCE"
echo "  url      : http://127.0.0.1:$PORT/"

# --------------------------------------------------------------------------- #
# 2. systemd --user service
# --------------------------------------------------------------------------- #
if [ "$SERVICE" -eq 0 ]; then
  echo
  echo "Skipped systemd service (--no-service). Run manually with:  $LINK --open"
  exit 0
fi

if ! command -v systemctl >/dev/null 2>&1 || ! systemctl --user show-environment >/dev/null 2>&1; then
  echo
  echo "No systemd --user session detected; run manually with:  $LINK --open"
  exit 0
fi

# Build a PATH for the unit from wherever uv + pi live now, plus the usual dirs.
UNIT_PATH="/usr/local/bin:/usr/bin:/bin"
for bin in uv pi node; do
  dir=$(command -v "$bin" 2>/dev/null || true)
  [ -n "$dir" ] || continue
  dir=$(dirname -- "$dir")
  case ":$UNIT_PATH:" in *":$dir:"*) ;; *) UNIT_PATH="$dir:$UNIT_PATH" ;; esac
done

CONFIG_HOME=${XDG_CONFIG_HOME:-$HOME/.config}
UNIT_DIR="$CONFIG_HOME/systemd/user"
UNIT="$UNIT_DIR/pi-sessions.service"
mkdir -p "$UNIT_DIR"

cat > "$UNIT" <<EOF
[Unit]
Description=pi sessions - local web UI for pi session files
After=default.target

[Service]
Type=simple
# pi-sessions is a uv script (inline deps); keep uv and pi on PATH.
Environment=PATH=$UNIT_PATH
ExecStart="$LINK" --port $PORT
Restart=on-failure
RestartSec=3

[Install]
WantedBy=default.target
EOF

systemctl --user daemon-reload
systemctl --user enable --now pi-sessions.service
echo
echo "  service  : $UNIT"
echo "  status   : systemctl --user status pi-sessions"
echo "  logs     : journalctl --user -u pi-sessions -f"
echo "  stop     : systemctl --user disable --now pi-sessions"
