# AGENTS.md — Pi Coding Agent Skills & Extensions

## Project Overview

This repository is a **collection of skills and extensions** for the [pi coding agent](https://github.com/badlogic/pi-coding-agent). It is NOT an application — it's a shared asset library that pi loads at runtime.

- **Skills** are self-contained capability packages (markdown + scripts + references) that pi loads on-demand via the [Agent Skills specification](https://agentskills.io/specification).
- **Extensions** are single-file TypeScript modules that hook into pi's lifecycle, register commands, and add custom TUI components.

## Repository Structure

```
pi-coding-agent-skills/
├── AGENTS.md              ← You are here
├── README.md               ← Public-facing docs (mirrors this structure)
├── .gitmodules             ← marimo-pair is a git submodule
├── .gitignore
├── .pi/
│   ├── extensions/         ← Symlinked/loaded by pi at runtime
│   └── skills/             ← Symlinked/loaded by pi at runtime
├── intercepted-commands/   ← Shell shims that block pip/poetry and redirect python → uv
│   ├── pip                ← Blocks pip, suggests uv add
│   ├── pip3               ← Blocks pip3, suggests uv add
│   ├── poetry             ← Blocks poetry, suggests uv init/add/sync/run
│   ├── python             ← Blocks -m pip/venv/py_compile, redirects through uv run
│   └── python3            ← Same as python
├── skills/                 ← Skill directories (linked individually into ~/.pi/agent/skills)
│   ├── uv-python/          ← SKILL.md + reference docs (scripts, build) — linked globally
│   ├── pi-web-access/      ← pi-web-access extension setup (installer + templates) — linked globally
│   │   ├── SKILL.md
│   │   ├── scripts/        ← install.sh, get-web-key.sh, web-keys-status.sh
│   │   ├── assets/         ← web-search.json + web-search-keys.env templates
│   │   └── reference/      ← Provider matrix + signup links
│   └── marimo-pair/        ← Git submodule — opt-in, NOT linked globally; DO NOT edit in-tree directly
│       ├── SKILL.md
│       ├── scripts/        ← Bash scripts (discover-servers.sh, execute-code.sh)
│       └── reference/       ← On-demand deep docs
├── mattpocock-skills/      ← Repo-scoped opt-in pi port of mattpocock/skills (NOT loaded globally)
│   ├── package.json        ← Pi package manifest (default loads engineering + productivity)
│   ├── README.md           ← Per-repo .pi/settings.json instructions
│   └── skills/             ← engineering/ (20), productivity/ (7), in-progress/ (8), misc/ (4)
├── tools/                  ← Standalone user programs (not agent capabilities, not loaded by pi)
│   └── pi-sessions/        ← Local session browser
│       ├── pi-sessions.py  ← stdlib-only uv script (web UI)
│       └── install.sh      ← Symlinks to ~/bin + systemd user service
├── extensions/             ← TypeScript extension files
│   ├── answer.ts           ← Q&A extraction hook for assistant messages
│   ├── pi-sessions.ts      ← /pi-sessions command: start service, open browser
│   └── uv.ts               ← Bash tool wrapper: blocks forbidden Python commands, prepends shims to PATH
└── lib/                    ← Shared modules imported by extensions (NOT loaded as extensions)
    └── uv-guard.ts         ← Single copy of the uv policy, shared by uv.ts and ssh-servers/ssh.ts
```

## Key Conventions

### Skills

1. **Every skill lives in `skills/<skill-name>/`** with a required `SKILL.md` at its root.
2. **SKILL.md uses YAML frontmatter** with at minimum `name` and `description`. Optional fields include `allowed-tools`.
3. **Frontmatter format:**
   ```yaml
   ---
   name: my-skill
   description: When and how to activate this skill.
   allowed-tools: Bash(bash my-script.sh *)
   ---
   ```
4. **Helper scripts** go in `skills/<skill-name>/scripts/` and must be executable (`chmod +x`).
5. **Reference docs** go in `skills/<skill-name>/reference/` — loaded on-demand, never inline in SKILL.md. Reference paths are relative to the SKILL.md directory.
6. **Do not duplicate content** between SKILL.md and references — SKILL.md should link to references for deep dives.

### Extensions

1. **Every extension is a single `.ts` file** in `extensions/`.
2. Extensions import from `@earendil-works/pi-coding-agent` (types: `ExtensionAPI`, `ExtensionContext`, `ModelRegistry`; utilities: `createBashTool`, `BorderedLoader`, etc.) and `@earendil-works/pi-ai` (LLM helpers: `complete`, `Model`, `Api`, `UserMessage`).
3. Extension TUI components import from `@earendil-works/pi-tui` (`Component`, `Editor`, `Key`, `TUI`, etc.).
4. **Default export pattern:**
   ```typescript
   import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
   export default function (pi: ExtensionAPI) { ... }
   ```
5. Extensions register commands via `pi.registerCommand(name, { description, handler })` and shortcuts via `pi.registerShortcut(key, { description, handler })`.
6. Extensions can use `ctx.ui.custom()` for interactive TUI and `ctx.ui.notify()` for toast messages.

### Shared modules (`lib/`)

1. **Code shared by more than one extension lives in `lib/`** as a plain `.ts` module with named exports. pi does not load `lib/` — it is imported, never auto-registered.
2. **Never copy a shared module.** Duplicating a policy or helper across repos/directories is forbidden; import the single copy instead.
3. **Import paths:** extensions in this repo use a relative import (`../lib/uv-guard.ts`); external consumers use `~/.pi/agent/lib/uv-guard.ts`, which is a symlink to this repo's `lib/` (see README installation). Both resolve to the same file.
4. **`lib/uv-guard.ts`** is the one shared module today: the uv policy (`checkUvCommand`, `uvCommandPrefix`, `interceptedCommandsPath`, `sshModeRequested`) used by `extensions/uv.ts` here and by `ssh.ts` in the separate `ssh-servers` repo (which replaces the bash tool over SSH). Do not re-implement these checks in either extension.

### Tools (`tools/`)

1. **A program the *user* runs belongs in `tools/`, not `skills/`.** Skills are model-invoked instructions; tools are standalone executables (web UIs, CLIs, installers) that the agent does not perform.
2. **`tools/` is not symlinked into `~/.pi/agent/`** — pi does not auto-load it. Reference it by absolute path from the repo, or wire it up with a thin extension.
3. **Wire-up, if any, goes in an extension.** `extensions/pi-sessions.ts` registers `/pi-sessions` to start the service and open the browser; all app logic stays in `tools/pi-sessions/pi-sessions.py`.
4. **A tool must ship `install.sh`** (idempotent, symlinks into `~/bin`, optionally a systemd user unit). Scripts must be executable and stdlib-only where possible (see `tools/pi-sessions/pi-sessions.py`, a `uv` script with inline metadata).
5. **Command naming:** pick a name that is unambiguous in the `/` menu. `/pi-sessions` mirrors the launcher, unit, and directory; never register `/sessions` (one character from the built-in `/session`).

## Important Constraints

- **marimo-pair is a git submodule** (`https://github.com/marimo-team/marimo-pair.git`). Changes to it should be made upstream, not in this repo. After upstream changes, update with `git submodule update --remote skills/marimo-pair`.
- **Skills are read at runtime by pi.** YAML frontmatter in SKILL.md is parsed by pi's skill loader — always validate frontmatter syntax before committing.
- **Bash scripts in skill directories** must use `chmod +x` and should use POSIX-compatible shebangs for portability.
- **Extensions have no bundler in this repo** — pi handles TypeScript compilation and bundling at load time. Do not add `package.json`, `tsconfig.json`, or `node_modules` to the extensions directory.
- **No build step.** This repo is consumed directly by pi from the filesystem. No compilation, bundling, or transpilation is needed locally.
- **intercepted-commands shims must be executable.** Run `chmod +x intercepted-commands/*` after any changes.

## Adding a New Skill

1. `mkdir skills/<skill-name>`
2. Create `skills/<skill-name>/SKILL.md` with YAML frontmatter (`name`, `description`, optionally `allowed-tools`)
3. Add `scripts/` for helper scripts, `reference/` for deep docs
4. Update the Skills table in `README.md`

## Adding a New Extension

1. Create `extensions/<name>.ts`
2. Export a default function receiving `ExtensionAPI`
3. Register commands and/or shortcuts inside the function
4. Update the Extensions table in `README.md`

## Adding a New Tool

1. `mkdir tools/<tool-name>`
2. Add the program (prefer `uv` scripts with inline metadata) and a `chmod +x` idempotent `install.sh`
3. Optionally add a thin `extensions/<tool-name>.ts` to register a command or shortcut
4. Update the Tools section in `README.md`

## Current Tools Summary

| Tool | Purpose | Key Details |
|------|---------|-------------|
| `pi-sessions` | Local web UI to browse/search/rename/trash session JSONL files | `pi-sessions.py` (stdlib-only uv script; reuses `pi --export` for transcripts; master-detail shell with session list + iframe); `install.sh` symlinks it to `~/bin/pi-sessions` and installs a systemd user service. `/pi-sessions` extension opens it |

## Current Skills Summary

| Skill | Purpose | Key Details |
|-------|---------|-------------|
| `uv-python` | Use `uv` instead of pip/python/venv | SKILL.md (policy + blocked commands table + pointers to `uv --help`), reference docs (scripts.md, build.md) — pure markdown, no scripts |
| `pi-web-access` | Reproducible multi-provider web-search setup | `scripts/install.sh` resolves the pi config dir and renders `assets/web-search.json.template` + copies `get-web-key.sh`/`web-keys-status.sh`; secrets live only in the generated `web-search-keys.env` |
| `socratic-tutor` | Socratic teaching / quizzing to mastery (pi port of `janestreet/agent_skills`) | Pure markdown, no scripts. State file `~/.pi/agent/tutor/<topic>.md` is the source of truth (survives `/compact`, `/new`); exercises are graded by running them (`uv run`, `bash`, `codemode`), never by the user's description |
| `marimo-pair` | Pair-program with live marimo notebooks (opt-in — not linked globally) | Bash scripts for server discovery + code execution, reference docs for marimo internals — git submodule; enable per repo via `.pi/settings.json` |
| `mattpocock-skills/*` (opt-in) | Pi port of `mattpocock/skills` (39 skills across `engineering/`, `productivity/`, `in-progress/`, `misc/`) | Lives in `mattpocock-skills/` (outside `skills/`) so it is never auto-loaded by directory symlink; enabled per repo via `.pi/settings.json` or, on this machine, globally via a `packages` entry in `~/.pi/agent/settings.json` (engineering + productivity = 11 advertised skills, ~1.1k tokens). Inlines wrapper primitives (`grill-me`, `grill-with-docs`), replaces `Call the Skill tool` with relative `read` links, uses `/skill:<name>` and `codemode` / `pi --no-session -p` subagents |

## Current Extensions Summary

| Extension | Purpose | Key Details |
|-----------|---------|-------------|
| `answer.ts` | Extract questions from assistant messages into interactive Q&A | Uses `complete()` for LLM extraction, custom `QnAComponent` TUI, prefers OpenCode Go models |
| `tokens-per-second.ts` | Display real-time token generation speed during streaming | Tracks `message_start`/`message_update`/`message_end` events, shows TPS in status bar, `/tps` command to toggle |
| `pi-sessions.ts` | Open the local session browser | `/pi-sessions` command; starts `pi-sessions.service` (or spawns the app detached), opens <http://127.0.0.1:8787/>. User-facing only — no agent-facing tool. Command is `/pi-sessions`, never `/sessions`, to stay legible next to built-in `/session` |
| `uv.ts` | Redirect Python tooling to uv equivalents | `createBashTool` with `commandPrefix` (PATH shims) + `spawnHook` (regex block), intercepts pip/pip3/poetry and python -m pip/venv/py_compile. Policy itself lives in `lib/uv-guard.ts` (shared with `ssh-servers/ssh.ts`); steps aside when pi runs with `--ssh`. |
| `subagent.ts` | Minimal one-shot subagent delegation | Single `subagent` tool (`task`, optional `tools`/`model`/`thinking`/`cwd`/`systemPrompt`) spawning `pi --mode json -p --no-session` with prompt via stdin. Zero-config personas, blocking foreground, depth capped at 1 via `--exclude-tools subagent`. Default model is `DEFAULT_MODEL` constant (`opencode-go/deepseek-v4.1-flash`), overridable per call via `model`. Default tools include `codemode` and `codemode`/`deferred`-exposure tools. Full prompt shown in renderCall (wraps to width). Collapsed activity funnel: `~` home shortening + adaptive middle-path compaction (E) → word-boundary wrap up to 2 rows/call (A) → head…tail splice on row 2 keeping last pipe/file tail (D); 12 visual-row budget for the tool log with `… N earlier lines (Ctrl+O)` hint; collapsed shows top-level structured records only (`codemode: … (N inner)` badge; legacy `toolLog` adapted). `Ctrl+O` expanded view uses slot-local `ExpandedCache` in a `WeakMap` keyed by `renderResult`'s `context.lastComponent` (reused `Text`/`HangingText`/`Markdown`), nesting inner calls via child `parentToolCallId` events + codemode `details.calls` correlation, full `codemode` scripts (`Markdown` code blocks), diagnostics, full Markdown report, and temp-file persistence (`0o600`, >24h cleanup on session start) when the 50 KB parent report cap triggers. Parallelism uses native parallel tool calls / `codemode`. Kills full process tree on abort/shutdown and uses a detached watchdog to prevent orphans on parent SIGKILL. |

## Testing

There is no test suite in this repo. Validate changes by:

1. **SKILL.md:** Check YAML frontmatter validity (no syntax errors, required fields present).
2. **Extensions:** Load in pi and exercise the registered commands manually.
3. **Bash scripts:** Run directly and verify output/exit codes.
4. **Links:** Ensure reference links in SKILL.md resolve correctly relative to the skill directory.

## Git Workflow

- `main` branch for stable releases
- Feature branches for new skills/extensions
- `marimo-pair` submodule: update via `git submodule update --remote`, commit the updated pointer
- Commit messages: conventional style (`feat:`, `fix:`, `docs:`) preferred