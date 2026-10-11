#!/usr/bin/env -S uv run --script
# /// script
# requires-python = ">=3.11"
# dependencies = []
# ///
"""
pi-sessions — a tiny local web UI to browse, search, rename, export and trash
your pi session JSONL files.

It reuses pi's own /export HTML design for the session view (the same layout
pi produces for `/share`), so transcripts look exactly like they do in pi.

Usage:
    uv run ~/bin/pi-sessions.py                 # http://127.0.0.1:8787
    uv run ~/bin/pi-sessions.py --open
    uv run ~/bin/pi-sessions.py --port 9000 --session-dir /path/to/sessions
    uv run ~/bin/pi-sessions.py --theme auto     # mirror pi's configured theme
    uv run ~/bin/pi-sessions.py --theme my.json  # custom CSS-variable palette

Theme:
    --theme example   bundled pi color scheme (default)
    --theme auto      read the palette from pi's current theme
    --theme FILE      JSON map of CSS variables, merged over the default

Routes:
    GET  /                 manager shell (session list + viewer); ?path= selects one
    GET  /session?path=..  redirects to /?path=.. (keeps old links working)
    GET  /raw?path=..      pi HTML export; add &embed=1&tree=1 for the iframe
    GET  /api/sessions     JSON index of every session
    POST /api/rename       {path, name}    append a session_info entry
    POST /api/delete       {path}          move to trash

Everything runs against local files only and binds to 127.0.0.1 by default.
"""

import argparse
import hashlib
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import threading
import time
import uuid
import webbrowser
from datetime import datetime, timezone
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from urllib.parse import parse_qs, quote, urlparse

HOME = Path.home()
DEFAULT_SESSIONS_DIR = HOME / ".pi" / "agent" / "sessions"
CACHE_DIR = HOME / ".cache" / "pi-sessions" / "exports"
TRASH_FILES = HOME / ".local" / "share" / "Trash" / "files"
TRASH_INFO = HOME / ".local" / "share" / "Trash" / "info"
EXPORT_TIMEOUT = 180

# --------------------------------------------------------------------------- #
# configuration
# --------------------------------------------------------------------------- #


def settings_session_dir() -> Path | None:
    """Honour a custom sessionDir from pi's settings.json, if present."""
    for candidate in (HOME / ".pi" / "agent" / "settings.json",):
        try:
            data = json.loads(candidate.read_text(encoding="utf-8"))
        except Exception:
            continue
        value = data.get("sessionDir")
        if isinstance(value, str) and value:
            return Path(os.path.expanduser(value))
    return None


def resolve_sessions_dir(cli_value: str | None) -> Path:
    if cli_value:
        return Path(os.path.expanduser(cli_value)).resolve()
    env = os.environ.get("PI_CODING_AGENT_SESSION_DIR")
    if env:
        return Path(os.path.expanduser(env)).resolve()
    configured = settings_session_dir()
    if configured:
        return configured.resolve()
    return DEFAULT_SESSIONS_DIR.resolve()


def iso_now() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.%f")[:-3] + "Z"


# --------------------------------------------------------------------------- #
# session parsing
# --------------------------------------------------------------------------- #

_USAGE_KEYS = ("input", "output", "cacheRead", "cacheWrite", "totalTokens")


def _content_text(content) -> str:
    if isinstance(content, str):
        return content
    if isinstance(content, list):
        parts = []
        for block in content:
            if not isinstance(block, dict):
                continue
            btype = block.get("type")
            if btype == "text" and isinstance(block.get("text"), str):
                parts.append(block["text"])
            elif btype == "image":
                parts.append("[image]")
        return "\n".join(parts)
    return ""


def _add_usage(acc: dict, usage) -> None:
    if not isinstance(usage, dict):
        return
    for key in _USAGE_KEYS:
        value = usage.get(key)
        if isinstance(value, (int, float)):
            acc[key] += value
    cost = usage.get("cost")
    if isinstance(cost, dict):
        total = cost.get("total")
        if isinstance(total, (int, float)):
            acc["cost"] += total


def parse_session(path: Path) -> dict | None:
    """Parse one session JSONL file into a compact metadata record."""
    try:
        stat = path.stat()
    except OSError:
        return None

    info = {
        "path": str(path),
        "rel": path.name,
        "id": "",
        "version": 1,
        "cwd": "",
        "created": "",
        "updated": stat.st_mtime,
        "size": stat.st_size,
        "name": None,
        "first_user": "",
        "preview": "",
        "model": "",
        "provider": "",
        "parent_session": None,
        "user": 0,
        "assistant": 0,
        "tool": 0,
        "system": 0,
        "entries": 0,
        "labels": {},
        "compactions": 0,
        "branch_summaries": 0,
        "usage_entries": 0,
        "has_error": False,
        "thinking": False,
        "tokens": {k: 0 for k in _USAGE_KEYS} | {"cost": 0.0},
    }

    header_seen = False
    try:
        with path.open("r", encoding="utf-8", errors="replace") as fh:
            for line in fh:
                if not line.strip():
                    continue
                info["entries"] += 1

                # Fast paths for the bulky entries we do not need to fully parse.
                if '"role":"toolResult"' in line:
                    info["tool"] += 1
                    if '"isError":true' in line:
                        info["has_error"] = True
                    continue

                if not header_seen and '"type":"session"' in line:
                    try:
                        entry = json.loads(line)
                    except ValueError:
                        continue
                    header_seen = True
                    info["id"] = entry.get("id", "")
                    info["version"] = entry.get("version", 1)
                    info["cwd"] = entry.get("cwd", "")
                    info["created"] = entry.get("timestamp", "")
                    info["parent_session"] = entry.get("parentSession")
                    continue

                # A single enormous message line (usually a data: image) is not
                # worth decoding just for metadata.
                if len(line) > 4_000_000:
                    continue

                try:
                    entry = json.loads(line)
                except ValueError:
                    continue

                etype = entry.get("type")
                if etype == "message":
                    msg = entry.get("message") or {}
                    role = msg.get("role")
                    if role == "user":
                        info["user"] += 1
                        if not info["first_user"]:
                            text = _content_text(msg.get("content"))
                            if text.strip():
                                info["first_user"] = text.strip()
                    elif role == "assistant":
                        info["assistant"] += 1
                        if msg.get("model"):
                            info["model"] = msg["model"]
                        if msg.get("provider"):
                            info["provider"] = msg["provider"]
                        if not info["thinking"]:
                            content = msg.get("content")
                            if isinstance(content, list) and any(
                                isinstance(b, dict) and b.get("type") == "thinking"
                                for b in content
                            ):
                                info["thinking"] = True
                        if msg.get("stopReason") == "error" or msg.get("isError"):
                            info["has_error"] = True
                        _add_usage(info["tokens"], msg.get("usage"))
                    elif role == "system":
                        info["system"] += 1
                elif etype == "model_change":
                    if not info["model"]:
                        info["model"] = entry.get("modelId", "")
                        info["provider"] = entry.get("provider", "")
                elif etype == "usage":
                    info["usage_entries"] += 1
                    _add_usage(info["tokens"], entry.get("usage"))
                elif etype == "session_info":
                    name = entry.get("name")
                    info["name"] = name if isinstance(name, str) and name else None
                elif etype == "label":
                    target = entry.get("targetId")
                    label = entry.get("label")
                    if target:
                        if label:
                            info["labels"][target] = label
                        else:
                            info["labels"].pop(target, None)
                elif etype == "compaction":
                    info["compactions"] += 1
                    _add_usage(info["tokens"], entry.get("usage"))
                elif etype == "branch_summary":
                    info["branch_summaries"] += 1
                    _add_usage(info["tokens"], entry.get("usage"))
    except OSError:
        return None

    if not info["cwd"]:
        # Fall back to the encoded directory name: --home-user-Work-foo--
        folder = path.parent.name
        info["cwd"] = folder.strip("-").replace("-", "/") or path.parent.name
    info["folder"] = path.parent.name
    info["project"] = info["cwd"]
    info["project_label"] = info["cwd"].replace(str(HOME), "~")
    info["title"] = info["name"] or (
        info["first_user"].splitlines()[0][:160] if info["first_user"] else "(empty session)"
    )
    info["preview"] = " ".join(info["first_user"].split())[:400]
    info["labels_list"] = sorted(info["labels"].values())
    info["messages"] = info["user"] + info["assistant"]
    info["tokens"]["total"] = info["tokens"]["totalTokens"]
    info["tokens"]["cost"] = round(info["tokens"]["cost"], 6)
    info["search"] = " ".join(
        filter(None, [info["title"], info["preview"], info["cwd"], info["model"], info["provider"], info["id"]])
    ).lower()
    return info


class SessionIndex:
    """Parse sessions on disk, caching results by mtime+size."""

    def __init__(self, root: Path, pi_bin: str | None):
        self.root = root
        self.pi_bin = pi_bin
        self._cache: dict[str, tuple[int, int, dict]] = {}
        self._lock = threading.Lock()

    def files(self) -> list[Path]:
        if not self.root.exists():
            return []
        return list(self.root.rglob("*.jsonl"))

    def get(self) -> tuple[list[dict], dict]:
        with self._lock:
            alive = set()
            for path in self.files():
                key = str(path)
                alive.add(key)
                try:
                    stat = path.stat()
                except OSError:
                    continue
                cached = self._cache.get(key)
                if cached and cached[0] == stat.st_mtime_ns and cached[1] == stat.st_size:
                    continue
                info = parse_session(path)
                if info is not None:
                    self._cache[key] = (stat.st_mtime_ns, stat.st_size, info)
                else:
                    self._cache.pop(key, None)
            for stale in set(self._cache) - alive:
                del self._cache[stale]

            sessions = [v[2] for v in self._cache.values()]

        stats = {
            "count": len(sessions),
            "projects": len({s["cwd"] for s in sessions}),
            "tokens": sum(s["tokens"]["totalTokens"] for s in sessions),
            "cost": round(sum(s["tokens"]["cost"] for s in sessions), 6),
            "size": sum(s["size"] for s in sessions),
            "messages": sum(s["messages"] for s in sessions),
            "root": str(self.root),
        }
        return sessions, stats

    def invalidate(self, path: Path) -> None:
        with self._lock:
            self._cache.pop(str(path), None)


# --------------------------------------------------------------------------- #
# export + theme extraction (uses the pi CLI)
# --------------------------------------------------------------------------- #


# --------------------------------------------------------------------------- #
# export + themes
# --------------------------------------------------------------------------- #

# The "example" color scheme: a concrete pi theme palette used as the manager's
# default. Override any variable with --theme <file.json>.
EXAMPLE_THEME: dict[str, str] = {
    "accent": "#8abeb7",
    "border": "#5f87ff",
    "borderAccent": "#00d7ff",
    "borderMuted": "#505050",
    "success": "#b5bd68",
    "error": "#cc6666",
    "warning": "#ffff00",
    "muted": "#808080",
    "dim": "#666666",
    "text": "#e5e5e7",
    "thinkingText": "#808080",
    "selectedBg": "#3a3a4a",
    "userMessageBg": "#343541",
    "userMessageText": "#e5e5e7",
    "customMessageBg": "#2d2838",
    "customMessageText": "#e5e5e7",
    "customMessageLabel": "#9575cd",
    "toolPendingBg": "#282832",
    "toolSuccessBg": "#283228",
    "toolErrorBg": "#3c2828",
    "toolTitle": "#e5e5e7",
    "toolOutput": "#808080",
    "mdHeading": "#f0c674",
    "mdLink": "#81a2be",
    "mdLinkUrl": "#666666",
    "mdCode": "#8abeb7",
    "mdCodeBlock": "#b5bd68",
    "mdCodeBlockBorder": "#808080",
    "mdQuote": "#808080",
    "mdQuoteBorder": "#808080",
    "mdHr": "#808080",
    "mdListBullet": "#8abeb7",
    "toolDiffAdded": "#b5bd68",
    "toolDiffRemoved": "#cc6666",
    "toolDiffContext": "#808080",
    "syntaxComment": "#6A9955",
    "syntaxKeyword": "#569CD6",
    "syntaxFunction": "#DCDCAA",
    "syntaxVariable": "#9CDCFE",
    "syntaxString": "#CE9178",
    "syntaxNumber": "#B5CEA8",
    "syntaxType": "#4EC9B0",
    "syntaxOperator": "#D4D4D4",
    "syntaxPunctuation": "#D4D4D4",
    "thinkingOff": "#505050",
    "thinkingMinimal": "#6e6e6e",
    "thinkingLow": "#5f87af",
    "thinkingMedium": "#81a2be",
    "thinkingHigh": "#b294bb",
    "thinkingXhigh": "#d183e8",
    "bashMode": "#b5bd68",
    "exportPageBg": "#18181e",
    "exportCardBg": "#1e1e24",
    "exportInfoBg": "#3c3728",
    "scrollbarTrack": "#1e1e24",
    "scrollbarThumb": "#505050",
    "searchMatchBg": "#3c3728",
    "searchMatchText": "#e5e5e7",
    "body-bg": "#18181e",
    "container-bg": "#1e1e24",
    "info-bg": "#3c3728",
}

_THEME_IGNORE = {
    "line-height", "sidebar-width", "sidebar-min-width",
    "sidebar-max-width", "sidebar-resizer-width",
}

_THEME_ROOT_RE = re.compile(r":root\s*\{([^}]*)\}\s*", re.S)


def theme_declarations(theme: dict) -> str:
    return "".join(f"      --{name}: {value};\n" for name, value in theme.items())


def apply_theme(html_text: str, decls: str) -> str:
    """Replace the first :root theme block of a pi export with our palette."""
    return _THEME_ROOT_RE.sub(lambda _m: ":root {\n" + decls + "    }\n", html_text, count=1)


def export_session(path: Path, pi_bin: str, theme_decls: str) -> Path:
    """Return a cached, themed pi HTML export for path, generating if needed."""
    stat = path.stat()
    key = hashlib.sha1(str(path).encode()).hexdigest()[:16]
    signature = hashlib.sha1(theme_decls.encode()).hexdigest()[:8]
    CACHE_DIR.mkdir(parents=True, exist_ok=True)
    target = CACHE_DIR / f"{key}_{stat.st_mtime_ns}_{stat.st_size}_{signature}.html"
    if target.exists() and target.stat().st_size > 0:
        return target

    for old in CACHE_DIR.glob(f"{key}_*.html"):
        try:
            old.unlink()
        except OSError:
            pass

    tmp = target.with_suffix(".tmp")
    subprocess.run(
        [pi_bin, "--export", str(path), str(tmp)],
        check=True,
        capture_output=True,
        text=True,
        timeout=EXPORT_TIMEOUT,
    )
    if not tmp.exists() or tmp.stat().st_size == 0:
        raise RuntimeError("pi export produced no output")
    text = tmp.read_text(encoding="utf-8", errors="replace")
    tmp.write_text(apply_theme(text, theme_decls), encoding="utf-8")
    tmp.replace(target)
    return target


def extract_theme_vars(index: SessionIndex, pi_bin: str | None) -> dict:
    """Read pi's currently configured theme by exporting a small session."""
    if not pi_bin:
        return dict(EXAMPLE_THEME)
    sessions, _ = index.get()
    candidates = sorted(sessions, key=lambda s: s["size"])
    for candidate in candidates[:3]:
        try:
            with tempfile.TemporaryDirectory() as tmpdir:
                out = Path(tmpdir) / "theme.html"
                subprocess.run(
                    [pi_bin, "--export", candidate["path"], str(out)],
                    check=True,
                    capture_output=True,
                    text=True,
                    timeout=EXPORT_TIMEOUT,
                )
                text = out.read_text(encoding="utf-8", errors="replace")
        except Exception:
            continue
        theme: dict[str, str] = {}
        for block in _THEME_ROOT_RE.findall(text):
            for match in re.finditer(r"(--[\w-]+)\s*:\s*([^;]+);", block):
                name = match.group(1)[2:]
                if name in _THEME_IGNORE:
                    continue
                theme[name] = match.group(2).strip()
        if len(theme) > 8:
            return theme
    return dict(EXAMPLE_THEME)


def resolve_theme(index: SessionIndex, pi_bin: str | None, spec: str) -> dict:
    """Resolve --theme: 'example', 'auto' (mirror pi's theme), or a JSON map."""
    spec = (spec or "example").strip()
    if spec == "example":
        return dict(EXAMPLE_THEME)
    if spec == "auto":
        return extract_theme_vars(index, pi_bin)
    path = Path(spec).expanduser()
    if not path.is_file():
        raise SystemExit(f"theme file not found: {path}")
    data = json.loads(path.read_text(encoding="utf-8"))
    theme = dict(EXAMPLE_THEME)
    for name, value in data.items():
        key = name[2:] if str(name).startswith("--") else str(name)
        theme[key] = str(value)
    return theme


# --------------------------------------------------------------------------- #
# mutations
# --------------------------------------------------------------------------- #


def rename_session(path: Path, name: str) -> None:
    """Append a session_info entry (same thing `/name` does)."""
    text = path.read_text(encoding="utf-8", errors="replace")
    if text and not text.endswith("\n"):
        text += "\n"
    last_id = None
    for line in reversed(text.splitlines()):
        if not line.strip():
            continue
        try:
            entry = json.loads(line)
        except ValueError:
            continue
        last_id = entry.get("id")
        break
    entry = {
        "type": "session_info",
        "id": uuid.uuid4().hex[:8],
        "parentId": last_id,
        "timestamp": iso_now(),
    }
    if name:
        entry["name"] = name
    path.write_text(text + json.dumps(entry, ensure_ascii=False) + "\n", encoding="utf-8")


def move_to_trash(path: Path) -> None:
    """Trash a session using trash-cli/gio when available, else XDG trash."""
    for command in (["trash", str(path)], ["gio", "trash", str(path)]):
        if shutil.which(command[0]):
            result = subprocess.run(command, capture_output=True, text=True)
            if result.returncode == 0:
                return
    TRASH_FILES.mkdir(parents=True, exist_ok=True)
    TRASH_INFO.mkdir(parents=True, exist_ok=True)
    stamp = time.strftime("%Y-%m-%dT%H:%M:%S")
    name = f"{path.stem}.{uuid.uuid4().hex[:6]}{path.suffix}"
    shutil.move(str(path), str(TRASH_FILES / name))
    (TRASH_INFO / f"{name}.trashinfo").write_text(
        f"[Trash Info]\nPath={path}\nDeletionDate={stamp}\n", encoding="utf-8"
    )


# --------------------------------------------------------------------------- #
# HTML
# --------------------------------------------------------------------------- #

INDEX_HTML = """<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1.0">
<title>π sessions</title>
<style>
:root {
__THEME__
}
* { margin: 0; padding: 0; box-sizing: border-box; }
:root { --sidebar-width: 390px; --radius: 6px; }
html, body { height: 100%; }
body {
  font-family: ui-monospace, 'Cascadia Code', 'Source Code Pro', Menlo, Consolas, 'DejaVu Sans Mono', monospace;
  font-size: 12px; line-height: 18px; color: var(--text); background: var(--body-bg);
  display: flex; flex-direction: column; overflow: hidden;
}
a { color: var(--mdLink); text-decoration: none; }
button, input, select { font-family: inherit; font-size: 11px; color: var(--text); }
button {
  background: transparent; border: 1px solid var(--dim); border-radius: 3px;
  padding: 4px 8px; cursor: pointer; white-space: nowrap;
}
button:hover { color: var(--text); border-color: var(--text); }
button.primary { border-color: var(--accent); color: var(--accent); }
button.active { background: var(--accent); border-color: var(--accent); color: var(--body-bg); }

/* top bar */
header.topbar {
  flex: 0 0 auto; display: flex; align-items: center; gap: 9px; flex-wrap: wrap;
  padding: 8px 12px; background: var(--container-bg); border-bottom: 1px solid var(--dim);
}
.brand { font-weight: 700; color: var(--accent); letter-spacing: .5px; white-space: nowrap; }
.brand .n { color: var(--muted); font-weight: 400; }
.spacer { flex: 1 1 auto; }
input.search, select {
  background: var(--body-bg); border: 1px solid var(--dim); border-radius: 3px; padding: 5px 9px;
}
input.search { width: min(340px, 32vw); }
input.search:focus, select:focus { outline: none; border-color: var(--accent); }

/* master-detail layout */
.layout { flex: 1; display: flex; min-height: 0; }
aside#sidebar {
  width: var(--sidebar-width); min-width: var(--sidebar-width); max-width: var(--sidebar-width);
  background: var(--container-bg); border-right: 1px solid var(--dim);
  display: flex; flex-direction: column; min-height: 0;
}
body.collapsed aside#sidebar, body.collapsed #resizer { display: none; }
#resizer { flex: 0 0 6px; width: 6px; cursor: col-resize; }
#resizer:hover { background: var(--selectedBg); }
.stats {
  flex: 0 0 auto; display: flex; flex-wrap: wrap; gap: 4px 12px; padding: 7px 12px;
  color: var(--muted); border-bottom: 1px solid var(--dim); font-size: 10px;
}
.stats b { color: var(--text); font-weight: 600; }
.list-scroll { flex: 1; overflow: auto; padding: 8px 0 40px; }

/* groups + rows */
.group { margin: 0 8px 8px; border: 1px solid var(--dim); border-radius: var(--radius); overflow: hidden; }
.group > summary {
  cursor: pointer; padding: 6px 10px; list-style: none; display: flex; gap: 8px; align-items: center;
  color: var(--mdHeading); border-bottom: 1px solid var(--dim); user-select: none;
}
.group > summary::-webkit-details-marker { display: none; }
.group > summary::before { content: "▸"; color: var(--muted); }
.group[open] > summary::before { content: "▾"; }
.group > summary .gpath { flex: 1; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.group > summary .gcount { color: var(--muted); }
.srow { display: flex; gap: 10px; padding: 8px 10px; cursor: pointer; border-bottom: 1px solid var(--dim); }
.srow:last-child { border-bottom: none; }
.srow:hover { background: var(--selectedBg); }
.srow.active { background: var(--selectedBg); box-shadow: inset 2px 0 0 var(--accent); }
.srow-main { flex: 1; min-width: 0; }
.srow-title { font-weight: 600; display: flex; align-items: center; gap: 6px; }
.srow-title .t { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.badge {
  font-size: 9px; font-weight: 400; padding: 1px 6px; border-radius: 8px;
  border: 1px solid var(--dim); color: var(--muted); white-space: nowrap;
}
.badge.err { color: var(--error); border-color: var(--error); }
.badge.label { color: var(--warning); border-color: var(--warning); }
.badge.fork { color: var(--syntaxVariable); border-color: var(--syntaxVariable); }
.srow-sub { color: var(--muted); margin-top: 2px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.srow-sub .model { color: var(--mdCodeBlock); }
.srow-side { display: flex; flex-direction: column; align-items: flex-end; gap: 4px; flex-shrink: 0; }
.srow-side .when { color: var(--muted); white-space: nowrap; font-size: 10px; }
.srow-actions { display: flex; gap: 4px; opacity: 0; transition: opacity .1s; }
.srow:hover .srow-actions, .srow.active .srow-actions { opacity: 1; }
.srow-actions button { padding: 1px 5px; font-size: 10px; }
.empty { color: var(--muted); padding: 30px 16px; text-align: center; }

/* content / viewer */
#content { flex: 1; min-width: 0; display: flex; flex-direction: column; min-height: 0; }
#empty-state { margin: auto; color: var(--muted); text-align: center; padding: 40px; line-height: 24px; }
#empty-state kbd, .kbd { border: 1px solid var(--dim); border-radius: 3px; padding: 0 4px; color: var(--muted); }
#viewer { flex: 1; display: none; flex-direction: column; min-height: 0; }
#viewer.on { display: flex; }
.toolbar {
  flex: 0 0 auto; display: flex; align-items: center; gap: 8px; padding: 6px 12px;
  background: var(--container-bg); border-bottom: 1px solid var(--dim);
}
.toolbar .title { font-weight: 600; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; max-width: 40%; }
.toolbar .meta { color: var(--muted); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; flex: 1; min-width: 0; font-size: 11px; }
iframe { flex: 1; width: 100%; border: 0; background: var(--body-bg); }
#overlay { display: none; }
.root-hint { color: var(--dim); }

@media (max-width: 900px) {
  aside#sidebar {
    position: fixed; top: 0; bottom: 0; left: 0; z-index: 99; width: min(var(--sidebar-width), 90vw);
    min-width: min(var(--sidebar-width), 90vw); max-width: min(var(--sidebar-width), 90vw);
    transform: translateX(-100%); transition: transform .25s; box-shadow: 0 0 40px rgba(0,0,0,.6);
  }
  body.mobile-open aside#sidebar { transform: translateX(0); }
  body.collapsed aside#sidebar { display: flex; transform: translateX(-100%); }
  #resizer { display: none; }
  #overlay {
    display: block; position: fixed; inset: 0; z-index: 98;
    background: rgba(0,0,0,.5); opacity: 0; pointer-events: none; transition: opacity .25s;
  }
  body.mobile-open #overlay { opacity: 1; pointer-events: auto; }
  .toolbar .title { max-width: 30%; }
}

@media print {
  header.topbar, aside#sidebar, #resizer, .toolbar { display: none !important; }
}
</style>
</head>
<body>
<header class="topbar">
  <button id="sidebar-toggle" title="Toggle session list (b)">☰</button>
  <div class="brand">π sessions <span class="n" id="count"></span></div>
  <input class="search" id="q" type="text" placeholder="Search sessions…   ( / )" autocomplete="off">
  <select id="project" title="Filter by project"></select>
  <select id="filter" title="Filter">
    <option value="all">All</option>
    <option value="named">Named</option>
    <option value="forked">Forked</option>
    <option value="labeled">Bookmarked</option>
    <option value="errors">Errors</option>
  </select>
  <select id="sort" title="Sort">
    <option value="updated">Recently updated</option>
    <option value="created">Newest</option>
    <option value="size">Largest</option>
    <option value="tokens">Most tokens</option>
    <option value="cost">Most expensive</option>
    <option value="messages">Most messages</option>
    <option value="name">Name</option>
  </select>
  <label class="badge" title="Group by project"><input type="checkbox" id="group" checked> group</label>
  <div class="spacer"></div>
  <button id="refresh" title="Rescan session files">⟳</button>
</header>
<div class="layout">
  <aside id="sidebar">
    <div class="stats" id="stats"></div>
    <div class="list-scroll" id="list"><div class="empty">loading…</div></div>
  </aside>
  <div id="resizer" title="Drag to resize"></div>
  <main id="content">
    <div id="empty-state">Select a session to read it here<br><span style="color:var(--dim)">or press <kbd>/</kbd> to search &nbsp;·&nbsp; <kbd>b</kbd> toggles this list</span></div>
    <div id="viewer">
      <div class="toolbar">
        <span class="title" id="vtitle"></span>
        <span class="meta" id="vmeta"></span>
        <button id="copy" title="Copy  pi --session …">copy resume</button>
        <button id="rename">rename</button>
        <button id="delete">trash</button>
        <button id="tree" title="Show/hide the session tree sidebar">tree</button>
        <a class="btn" id="rawlink" target="_blank" rel="noopener" style="border:1px solid var(--dim);border-radius:3px;padding:4px 8px;color:var(--text)">open raw ↗</a>
      </div>
      <iframe id="frame" title="session transcript"></iframe>
    </div>
  </main>
</div>
<div id="overlay"></div>

<script>
const state = { all: [], stats: null, sort: 'updated', q: '', project: 'all', filter: 'all', group: true, current: null, tree: false };
const $ = (id) => document.getElementById(id);
const esc = (v) => String(v ?? '').replace(/[&<>"']/g, (c) => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));

function fmtNum(n) { if (n >= 1e6) return (n / 1e6).toFixed(2) + 'M'; if (n >= 1e3) return (n / 1e3).toFixed(1) + 'k'; return String(n ?? 0); }
function fmtSize(n) { if (n >= 1048576) return (n / 1048576).toFixed(1) + ' MB'; if (n >= 1024) return (n / 1024).toFixed(0) + ' KB'; return n + ' B'; }
function money(c) { return c > 0 ? '$' + (c < 0.01 ? c.toFixed(4) : c.toFixed(3)) : ''; }
function ago(sec) {
  const d = Date.now() / 1000 - sec;
  if (d < 60) return 'just now';
  if (d < 3600) return Math.floor(d / 60) + 'm ago';
  if (d < 86400) return Math.floor(d / 3600) + 'h ago';
  if (d < 2592000) return Math.floor(d / 86400) + 'd ago';
  return new Date(sec * 1000).toISOString().slice(0, 10);
}
function shellq(p) { return "'" + String(p).replace(/'/g, "'\\\\''") + "'"; }
function shortPath(p) { return String(p).replace(/^\\/home\\/[^/]+/, '~'); }
function find(path) { return state.all.find((s) => s.path === path); }

async function post(url, body) {
  const r = await fetch(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  if (!r.ok) { alert(await r.text()); return null; }
  return r.json();
}

function matches(s) {
  if (state.project !== 'all' && s.cwd !== state.project) return false;
  if (state.filter === 'named' && !s.name) return false;
  if (state.filter === 'forked' && !s.parent_session) return false;
  if (state.filter === 'labeled' && !s.labels_list.length) return false;
  if (state.filter === 'errors' && !s.has_error) return false;
  if (state.q && !s.search.includes(state.q)) return false;
  return true;
}

function sortList(list) {
  const cmp = {
    updated: (a, b) => b.updated - a.updated,
    created: (a, b) => String(b.created).localeCompare(String(a.created)),
    size: (a, b) => b.size - a.size,
    tokens: (a, b) => b.tokens.totalTokens - a.tokens.totalTokens,
    cost: (a, b) => b.tokens.cost - a.tokens.cost,
    messages: (a, b) => b.messages - a.messages,
    name: (a, b) => a.title.toLowerCase().localeCompare(b.title.toLowerCase()),
  }[state.sort];
  return list.sort(cmp);
}

function row(s) {
  const badges = [];
  if (s.parent_session) badges.push('<span class="badge fork">fork</span>');
  if (s.labels_list.length) badges.push('<span class="badge label">' + s.labels_list.length + ' ★</span>');
  if (s.compactions) badges.push('<span class="badge">' + s.compactions + ' compact</span>');
  if (s.thinking) badges.push('<span class="badge">thinking</span>');
  if (s.has_error) badges.push('<span class="badge err">error</span>');
  const sub = [
    '<span class="proj">' + esc(shortPath(s.cwd)) + '</span>',
    s.model ? '<span class="model">' + esc(s.provider ? s.provider + '/' + s.model : s.model) + '</span>' : '',
    s.messages + ' msgs',
    fmtNum(s.tokens.totalTokens) + ' tok',
    money(s.tokens.cost),
    fmtSize(s.size),
  ].filter(Boolean).join(' · ');
  return '<div class="srow" data-path="' + esc(s.path) + '" title="' + esc(s.title) + '">' +
    '<div class="srow-main">' +
      '<div class="srow-title"><span class="t">' + esc(s.title) + '</span>' + badges.join('') + '</div>' +
      '<div class="srow-sub">' + sub + '</div>' +
    '</div>' +
    '<div class="srow-side">' +
      '<div class="when" title="' + esc(new Date(s.updated * 1000).toISOString()) + '">' + ago(s.updated) + '</div>' +
      '<div class="srow-actions">' +
        '<button data-act="copy" title="Copy  pi --session …">⧉</button>' +
        '<button data-act="rename" title="Rename">✎</button>' +
        '<button data-act="delete" title="Move to trash">✕</button>' +
      '</div>' +
    '</div>' +
  '</div>';
}

function projectSelect() {
  const counts = new Map();
  for (const s of state.all) counts.set(s.cwd, (counts.get(s.cwd) || 0) + 1);
  const items = [...counts.entries()].sort((a, b) => b[1] - a[1]);
  const options = ['<option value="all">All projects (' + state.all.length + ')</option>'];
  for (const [cwd, n] of items) {
    options.push('<option value="' + esc(cwd) + '">' + esc(shortPath(cwd)) + ' (' + n + ')</option>');
  }
  $('project').innerHTML = options.join('');
  $('project').value = state.project;
}

function applyActive() {
  document.querySelectorAll('.srow').forEach((el) => el.classList.toggle('active', el.dataset.path === state.current));
}

function render() {
  const list = sortList(state.all.filter(matches));
  $('count').textContent = state.all.length ? '(' + list.length + '/' + state.all.length + ')' : '';
  if (state.stats) {
    $('stats').innerHTML =
      '<span><b>' + state.stats.count + '</b> sessions</span>' +
      '<span><b>' + state.stats.projects + '</b> projects</span>' +
      '<span><b>' + fmtNum(state.stats.tokens) + '</b> tokens</span>' +
      (state.stats.cost > 0 ? '<span><b>' + money(state.stats.cost) + '</b> spent</span>' : '') +
      '<span><b>' + fmtSize(state.stats.size) + '</b> disk</span>';
  }
  if (!list.length) { $('list').innerHTML = '<div class="empty">no sessions match</div>'; return; }
  if (!state.group) { $('list').innerHTML = list.map(row).join(''); applyActive(); return; }

  const groups = new Map();
  for (const s of list) { if (!groups.has(s.cwd)) groups.set(s.cwd, []); groups.get(s.cwd).push(s); }
  const ordered = [...groups.entries()].sort((a, b) => b[1][0].updated - a[1][0].updated);
  $('list').innerHTML = ordered.map(([cwd, items]) => {
    const open = state.q || state.project !== 'all' || items.length === 1 || items.some((s) => s.path === state.current);
    return '<details class="group"' + (open ? ' open' : '') + '>' +
      '<summary><span class="gpath">' + esc(shortPath(cwd)) + '</span><span class="gcount">' + items.length + ' · ' + ago(items[0].updated) + '</span></summary>' +
      items.map(row).join('') +
    '</details>';
  }).join('');
  applyActive();
}

function rawUrl(path) {
  return '/raw?path=' + encodeURIComponent(path) + '&embed=1&tree=' + (state.tree ? '1' : '0');
}

function setTreeButton() { $('tree').classList.toggle('active', state.tree); }

function clearViewer() {
  state.current = null;
  $('viewer').classList.remove('on');
  $('empty-state').style.display = '';
  $('frame').src = 'about:blank';
  document.title = 'π sessions';
  applyActive();
}

function selectPath(path, push) {
  const s = find(path);
  if (!s) return;
  state.current = path;
  $('vtitle').textContent = s.title;
  $('vmeta').textContent = [
    shortPath(s.cwd),
    s.model ? (s.provider ? s.provider + '/' + s.model : s.model) : '',
    s.messages + ' msgs',
    fmtNum(s.tokens.totalTokens) + ' tok',
    money(s.tokens.cost),
  ].filter(Boolean).join(' · ');
  $('frame').src = rawUrl(path);
  $('rawlink').href = '/raw?path=' + encodeURIComponent(path);
  $('viewer').classList.add('on');
  $('empty-state').style.display = 'none';
  setTreeButton();
  applyActive();
  const active = document.querySelector('.srow.active');
  if (active) active.scrollIntoView({ block: 'nearest' });
  if (push) history.pushState({ path }, '', '/?path=' + encodeURIComponent(path));
  document.title = s.title + ' — π sessions';
  if (matchMedia('(max-width: 900px)').matches) document.body.classList.remove('mobile-open');
}

document.addEventListener('click', async (e) => {
  const btn = e.target.closest('button[data-act]');
  const rowEl = e.target.closest('.srow');
  if (btn && rowEl) {
    e.stopPropagation();
    const path = rowEl.dataset.path;
    const s = find(path);
    if (btn.dataset.act === 'copy') {
      navigator.clipboard.writeText('pi --session ' + shellq(path));
      btn.textContent = '✓'; setTimeout(() => (btn.textContent = '⧉'), 900);
    } else if (btn.dataset.act === 'rename') {
      const name = prompt('Session name (leave empty to clear):', s?.name || '');
      if (name === null) return;
      if (await post('/api/rename', { path, name: name.trim() })) load();
    } else if (btn.dataset.act === 'delete') {
      if (!confirm('Move this session to trash?\\n\\n' + (s?.title || path))) return;
      if (await post('/api/delete', { path })) { if (state.current === path) clearViewer(); load(); }
    }
    return;
  }
  if (rowEl) selectPath(rowEl.dataset.path, true);
});

$('tree').onclick = () => {
  state.tree = !state.tree;
  setTreeButton();
  try { $('frame').contentWindow.postMessage({ type: 'pi-tree', show: state.tree }, '*'); } catch (err) {}
};

$('sidebar-toggle').onclick = () => {
  if (matchMedia('(max-width: 900px)').matches) {
    document.body.classList.toggle('mobile-open');
  } else {
    document.body.classList.toggle('collapsed');
    localStorage.setItem('pisess:collapsed', document.body.classList.contains('collapsed') ? '1' : '0');
  }
};
$('overlay').onclick = () => document.body.classList.remove('mobile-open');

$('q').addEventListener('input', (e) => { state.q = e.target.value.trim().toLowerCase(); render(); });
$('project').addEventListener('change', (e) => { state.project = e.target.value; render(); });
$('filter').addEventListener('change', (e) => { state.filter = e.target.value; render(); });
$('sort').addEventListener('change', (e) => { state.sort = e.target.value; render(); });
$('group').addEventListener('change', (e) => { state.group = e.target.checked; render(); });
$('refresh').addEventListener('click', () => load());

$('copy').onclick = () => {
  if (!state.current) return;
  navigator.clipboard.writeText('pi --session ' + shellq(state.current));
  $('copy').textContent = 'copied ✓';
  setTimeout(() => ($('copy').textContent = 'copy resume'), 1000);
};
$('rename').onclick = async () => {
  const s = find(state.current);
  if (!s) return;
  const name = prompt('Session name (leave empty to clear):', s.name || '');
  if (name === null) return;
  if (await post('/api/rename', { path: s.path, name: name.trim() })) load();
};
$('delete').onclick = async () => {
  const s = find(state.current);
  if (!s) return;
  if (!confirm('Move this session to trash?\\n\\n' + s.title)) return;
  if (await post('/api/delete', { path: s.path })) { clearViewer(); history.pushState({}, '', '/'); load(); }
};

document.addEventListener('keydown', (e) => {
  const typing = document.activeElement === $('q') || /^(INPUT|SELECT|TEXTAREA)$/.test(document.activeElement?.tagName || '');
  if (e.key === '/' && !typing) { e.preventDefault(); $('q').focus(); }
  else if (e.key === 'b' && !typing) { $('sidebar-toggle').click(); }
  else if (e.key === 'Escape') {
    if (document.activeElement === $('q')) { $('q').value = ''; state.q = ''; render(); $('q').blur(); }
    else if (document.body.classList.contains('mobile-open')) document.body.classList.remove('mobile-open');
  }
});

window.addEventListener('popstate', () => {
  const p = new URLSearchParams(location.search).get('path');
  if (p && find(p)) selectPath(p, false); else clearViewer();
});

(function setupResizer() {
  const r = $('resizer');
  let dragging = false;
  r.addEventListener('pointerdown', (e) => {
    dragging = true; r.setPointerCapture?.(e.pointerId); document.body.style.userSelect = 'none';
  });
  r.addEventListener('pointermove', (e) => {
    if (!dragging) return;
    const w = Math.max(240, Math.min(820, e.clientX));
    document.documentElement.style.setProperty('--sidebar-width', w + 'px');
  });
  r.addEventListener('pointerup', (e) => {
    if (!dragging) return;
    dragging = false; document.body.style.userSelect = '';
    localStorage.setItem('pisess:sidebar-width', getComputedStyle(document.documentElement).getPropertyValue('--sidebar-width').trim());
    r.releasePointerCapture?.(e.pointerId);
  });
})();

async function load(opts) {
  opts = opts || {};
  const r = await fetch('/api/sessions');
  const data = await r.json();
  state.all = data.sessions;
  state.stats = data.stats;
  projectSelect();
  render();
  if (opts.bootstrap) {
    const p = new URLSearchParams(location.search).get('path');
    if (p && find(p)) selectPath(p, false); else clearViewer();
  } else if (state.current && find(state.current)) {
    const s = find(state.current);
    $('vtitle').textContent = s.title;
    applyActive();
  } else if (state.current) {
    clearViewer();
  }
}

if (localStorage.getItem('pisess:collapsed') === '1') document.body.classList.add('collapsed');
const savedWidth = localStorage.getItem('pisess:sidebar-width');
if (savedWidth) document.documentElement.style.setProperty('--sidebar-width', savedWidth);
load({ bootstrap: true });
</script>
</body>
</html>
"""


# Injected into a pi export when it is shown inside the shell's iframe. Lets the
# manager hide/show the transcript's own tree sidebar via postMessage.
EMBED_INJECT = """
<style>
  body.pi-hide-tree #sidebar,
  body.pi-hide-tree #sidebar-resizer { display: none !important; }
</style>
<script>
(function () {
  window.addEventListener('message', function (e) {
    var d = e.data;
    if (d && d.type === 'pi-tree') {
      document.body.classList.toggle('pi-hide-tree', !d.show);
    }
  });
})();
</script>
"""


def embed_export(data: bytes, show_tree: bool) -> bytes:
    """Prepare a pi export for the manager's iframe."""
    text = data.decode("utf-8", "replace")
    body_class = "" if show_tree else ' class="pi-hide-tree"'
    text = re.sub(r"<body([^>]*)>", lambda m: "<body" + m.group(1) + body_class + ">", text, count=1)
    text = text.replace("</body>", EMBED_INJECT + "\n</body>", 1)
    return text.encode("utf-8")


# --------------------------------------------------------------------------- #
# HTTP server
# --------------------------------------------------------------------------- #


class Handler(BaseHTTPRequestHandler):
    protocol_version = "HTTP/1.1"
    server_version = "pi-sessions"

    index: SessionIndex
    pi_bin: str | None
    theme_decls: str = ""

    def log_message(self, fmt, *args):  # quieter logs
        sys.stderr.write("%s %s\n" % (self.address_string(), fmt % args))

    # -- helpers ----------------------------------------------------------- #
    def _send(self, code: int, body: bytes, content_type: str) -> None:
        self.send_response(code)
        self.send_header("Content-Type", content_type)
        self.send_header("Content-Length", str(len(body)))
        self.send_header("Cache-Control", "no-store")
        self.end_headers()
        try:
            self.wfile.write(body)
        except (BrokenPipeError, ConnectionResetError):
            pass

    def _json(self, code: int, payload) -> None:
        self._send(code, json.dumps(payload).encode(), "application/json; charset=utf-8")

    def _text(self, code: int, message: str) -> None:
        self._send(code, message.encode(), "text/plain; charset=utf-8")

    def _resolve(self, rel_or_abs: str) -> Path | None:
        if not rel_or_abs:
            return None
        candidate = Path(rel_or_abs)
        if not candidate.is_absolute():
            candidate = self.index.root / candidate
        try:
            candidate = candidate.resolve()
        except OSError:
            return None
        root = self.index.root.resolve()
        if root != candidate and root not in candidate.parents:
            return None
        if candidate.suffix != ".jsonl" or not candidate.is_file():
            return None
        return candidate

    def _body_json(self) -> dict:
        length = int(self.headers.get("Content-Length") or 0)
        raw = self.rfile.read(length) if length else b"{}"
        try:
            data = json.loads(raw.decode("utf-8"))
        except ValueError:
            return {}
        return data if isinstance(data, dict) else {}

    def theme(self) -> str:
        return Handler.theme_decls

    # -- verbs ------------------------------------------------------------- #
    def do_GET(self):
        parsed = urlparse(self.path)
        route, query = parsed.path, parse_qs(parsed.query)
        try:
            if route in ("/", "/index.html"):
                page = INDEX_HTML.replace("__THEME__", self.theme())
                return self._send(200, page.encode(), "text/html; charset=utf-8")

            if route == "/api/sessions":
                sessions, stats = self.index.get()
                sessions = sorted(sessions, key=lambda s: s["updated"], reverse=True)
                return self._json(200, {"sessions": sessions, "stats": stats})

            if route == "/session":
                # Session view now lives in the master-detail shell at /?path=
                raw_path = (query.get("path") or [""])[0]
                location = "/?path=" + quote(raw_path)
                self.send_response(302)
                self.send_header("Location", location)
                self.send_header("Content-Length", "0")
                self.end_headers()
                return

            if route == "/raw":
                path = self._resolve((query.get("path") or [""])[0])
                if not path:
                    return self._text(404, "session not found")
                try:
                    exported = export_session(path, self.pi_bin or "pi", self.theme())
                except Exception as exc:  # noqa: BLE001
                    return self._text(500, f"export failed: {exc}")
                data = exported.read_bytes()
                if (query.get("embed") or ["0"])[0] == "1":
                    show_tree = (query.get("tree") or ["0"])[0] == "1"
                    data = embed_export(data, show_tree)
                return self._send(200, data, "text/html; charset=utf-8")

            return self._text(404, "not found")
        except Exception as exc:  # noqa: BLE001
            self._text(500, f"error: {exc}")

    def do_POST(self):
        route = urlparse(self.path).path
        data = self._body_json()
        path = self._resolve(str(data.get("path", "")))
        if route in ("/api/rename", "/api/delete"):
            if not path:
                return self._text(400, "invalid session path")
        try:
            if route == "/api/rename":
                rename_session(path, str(data.get("name", "")).strip())
                self.index.invalidate(path)
                return self._json(200, {"ok": True})
            if route == "/api/delete":
                move_to_trash(path)
                self.index.invalidate(path)
                return self._json(200, {"ok": True})
        except Exception as exc:  # noqa: BLE001
            return self._text(500, f"error: {exc}")
        return self._text(404, "not found")


# --------------------------------------------------------------------------- #
# main
# --------------------------------------------------------------------------- #


def main() -> int:
    parser = argparse.ArgumentParser(description="Local web UI for pi session files.")
    parser.add_argument("--host", default="127.0.0.1")
    parser.add_argument("--port", type=int, default=8787)
    parser.add_argument("--session-dir", help="override the session directory")
    parser.add_argument("--pi-bin", help="path to the pi executable (default: found on PATH)")
    parser.add_argument("--theme", default="example",
                        help="color scheme: 'example' (bundled palette, default), "
                             "'auto' (mirror pi's current theme), or a JSON file of CSS vars")
    parser.add_argument("--open", action="store_true", help="open the page in a browser")
    args = parser.parse_args()

    root = resolve_sessions_dir(args.session_dir)
    if not root.exists():
        print(f"warning: session directory does not exist: {root}", file=sys.stderr)

    pi_bin = args.pi_bin or shutil.which("pi")
    if not pi_bin:
        print("warning: 'pi' not found on PATH; exports will fail (use --pi-bin)", file=sys.stderr)

    index = SessionIndex(root, pi_bin)
    theme = resolve_theme(index, pi_bin, args.theme)
    Handler.index = index
    Handler.pi_bin = pi_bin
    Handler.theme_decls = theme_declarations(theme)

    url = f"http://{args.host}:{args.port}/"
    httpd = ThreadingHTTPServer((args.host, args.port), Handler)
    print(f"pi sessions  →  {url}")
    print(f"sessions dir →  {root}")
    print(f"theme        →  {args.theme}")
    print(f"cache dir    →  {CACHE_DIR}")
    print("Ctrl+C to stop")
    if args.open:
        threading.Timer(0.6, lambda: webbrowser.open(url)).start()
    try:
        httpd.serve_forever()
    except KeyboardInterrupt:
        print("\nbye")
    finally:
        httpd.server_close()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
