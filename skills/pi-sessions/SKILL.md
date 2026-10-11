---
name: pi-sessions
description: Browse, search, read, rename, export and trash pi session JSONL files in a local web UI. Use when the user wants a session manager, to list or grep their pi sessions, to open a past conversation in a browser, to rename or delete sessions, or to view a pi transcript with the same layout as `/share`. Also use when asked about `~/.pi/agent/sessions`, session JSONL files, or running a local transcript viewer.
---

# Pi Sessions

A single-file local web UI for the session JSONL files pi writes under
`~/.pi/agent/sessions/`. It reuses pi's own `--export` HTML for the transcript
view, so sessions look exactly like the `/share` page.

Everything is stdlib-only, runs under `uv`, and binds to `127.0.0.1` by default.

## Install

```sh
skills/pi-sessions/scripts/install.sh            # symlink + systemd user service
skills/pi-sessions/scripts/install.sh --no-service
```

The installer is idempotent and:

1. Symlinks `scripts/pi-sessions.py` to `~/bin/pi-sessions`.
2. Writes a `systemd --user` unit (`pi-sessions.service`) and enables it, so the
   page is always available at <http://127.0.0.1:8787/>.
3. Prints the URL and how to manage the service.

## Run manually

```sh
pi-sessions                 # http://127.0.0.1:8787
pi-sessions --open
pi-sessions --port 9000
pi-sessions --session-dir /path/to/sessions
pi-sessions --theme auto     # mirror pi's configured theme
pi-sessions --theme my.json  # custom CSS-variable palette
```

## What it does

- **Left sidebar** lists every session (grouped by project) with search, project
  filter, sort, per-session token/cost/size stats, and rename / trash / copy
  resume-command actions.
- **Right pane** renders the selected transcript via pi's `/export` design.
- **`tree`** toggles the transcript's own branch sidebar; **`☰`** / `b` collapses
  the session list; `/` focuses search.
- **Rename** appends a `session_info` entry (same as pi's `/name`). **Trash**
  uses `trash` / `gio trash` / XDG Trash, so sessions are recoverable.
- **Theme** is a bundled pi color scheme; `--theme auto` mirrors whatever pi is
  configured with, and `--theme FILE.json` merges a custom palette.

## Routes

| Route | Purpose |
|-------|---------|
| `GET /` | manager shell; `?path=<abs.jsonl>` preselects a session |
| `GET /session?path=…` | 302 redirect to `/?path=…` (keeps old links working) |
| `GET /raw?path=…` | pi's HTML export (`&embed=1&tree=1` for the iframe) |
| `GET /api/sessions` | JSON index of every parsed session |
| `POST /api/rename` | `{path, name}` — append a `session_info` entry |
| `POST /api/delete` | `{path}` — move to trash |

## Requirements

- `uv` on `PATH` (the script carries its own inline dependency metadata).
- The `pi` CLI on `PATH` (or `--pi-bin`) for HTML exports. The systemd unit adds
  mise shims to `PATH` so `pi` is found.
