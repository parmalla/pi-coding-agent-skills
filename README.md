# Pi Coding Agent Skills & Extensions

A collection of skills and extensions for [pi coding agent](https://github.com/badlogic/pi-coding-agent).

## Skills

Skills are self-contained capability packages that the agent loads on-demand. They provide specialized workflows, setup instructions, helper scripts, and reference documentation for specific tasks.

See the [Agent Skills specification](https://agentskills.io/specification) for the standard format.

### Skill Structure

Each skill is a directory containing a `SKILL.md` file:

```
skills/
└── my-skill/
    ├── SKILL.md              # Required: frontmatter + instructions
    ├── scripts/              # Helper scripts
    ├── references/           # Detailed docs loaded on-demand
    └── assets/               # Templates and other assets
```

### Available Skills

| Skill | Description |
|-------|-------------|
| [uv-python](skills/uv-python/) | Use `uv` instead of pip/python/venv — run scripts with `uv run`, add deps with `uv add`, inline script metadata for standalone scripts |
| [pi-web-access](skills/pi-web-access/) | Set up and key the pi-web-access extension — one-file provider credentials, free-tier key checklist, `web-search.json` template, and status helper |
| [socratic-tutor](skills/socratic-tutor/) | Teach, quiz, and drill the user to mastery with the Socratic method — diagnostic placement, skill map (levels 0-5), one question at a time, exercises checked by running them, spaced review, and durable state in `~/.pi/agent/tutor/` |

### Opt-In Skills

Some skills in `skills/` are **not** linked globally — link only the ones you want available in every session.

[marimo-pair](skills/marimo-pair/) pairs with a live marimo notebook (server discovery, code execution, marimo internals reference). It is a git submodule and is enabled per repo rather than globally. To use it in a specific repository, add it to that repo's `.pi/settings.json`:

```json
{
  "skills": [
    "/path/to/pi-coding-agent-skills/skills/marimo-pair"
  ]
}
```

Or symlink it into that repo's own `.pi/skills/` directory.

### Repo-Scoped Opt-In Skills (`mattpocock-skills/`)

[mattpocock-skills/](mattpocock-skills/) holds the pi port of [mattpocock/skills](https://github.com/mattpocock/skills) (39 skills across `engineering/`, `productivity/`, `in-progress/`, and `misc/`, including `grill-me` and `grill-with-docs`). It lives outside `skills/` so it is **not loaded by directory symlink**; enable the full suite, a bucket, or individual skills in a repository's `.pi/settings.json` — or globally, by putting the same `packages` entry in `~/.pi/agent/settings.json` (standard suite costs ~1.1k tokens per session):

```json
{
  "packages": [
    "~/Work/pi-coding-agent-skills/mattpocock-skills"
  ]
}
```

Or pick individual skills:

```json
{
  "skills": [
    "~/Work/pi-coding-agent-skills/mattpocock-skills/skills/productivity/grill-me",
    "~/Work/pi-coding-agent-skills/mattpocock-skills/skills/engineering/grill-with-docs"
  ]
}
```

See [mattpocock-skills/README.md](mattpocock-skills/README.md) for the full bucket listing and pi adaptations.

### Creating a New Skill

1. Create a new directory under `skills/`: `mkdir skills/my-skill`
2. Create `SKILL.md` with proper frontmatter:
   ```markdown
   ---
   name: my-skill
   description: What this skill does and when to use it.
   ---

   # My Skill

   ## Usage
   Instructions here...
   ```
3. Add any helper scripts, references, or assets

## Extensions

Extensions are TypeScript modules that extend pi's behavior. They can subscribe to lifecycle events, register custom tools, add commands, and more.

### Extension Structure

Each extension is a `.ts` file in the `extensions/` directory:

```
extensions/
├── my-extension.ts       # Single file extension
└── my-extension/         # Directory extension (index.ts is the entry point)
    ├── index.ts
    └── README.md         # Optional: docs that are not loaded by pi
```

### Available Extensions

| Extension | Description |
|-----------|-------------|
| [answer](extensions/answer.ts) | Extract questions from assistant responses into an interactive Q&A — use `/answer` command or `Ctrl+.` shortcut |
| [tokens-per-second](extensions/tokens-per-second.ts) | Display real-time token generation speed (TPS) during assistant streaming — use `/tps` command to toggle or show last stats |
| [uv](extensions/uv.ts) | Redirect Python tooling to uv — blocks pip/poetry/venv and redirects python through `uv run`. Policy lives in [lib/uv-guard.ts](lib/uv-guard.ts), shared with `ssh-servers/ssh.ts` |
| [pi-sessions](extensions/pi-sessions.ts) | Open the local session browser — the `/pi-sessions` command starts `pi-sessions.service` and opens <http://127.0.0.1:8787/>. App lives in [tools/pi-sessions/](tools/pi-sessions/) |
| [subagent](extensions/subagent/) | Minimal one-shot subagent tool (`extensions/subagent/` multi-file directory extension) — runs a self-contained task in an isolated `pi --mode json` subprocess and returns its final report. Blocking foreground; `exposure: "model-only"` keeps it out of codemode scripts; parallel fan-out via native multiple `subagent` tool calls in one turn (each renders as its own top-level card). Explicit process lifecycle FSM (`lifecycle.ts`) + JSONL protocol reducer (`protocol.ts`) + codemode-aware tool tracker (`tracker.ts`). Assistant usage is recorded per child model via `pi.appendUsage()` while nested tool/compaction usage returns once under pi's native `Tools/summaries` bucket (with fallback to `result.usage` if `appendUsage` fails). Defaults to `opencode-go/deepseek-v4.1-flash` (edit `DEFAULT_MODEL` in `extensions/subagent/config.ts` to change, or pass `model` per call); `codemode` (plus codemode/deferred-exposure tools) enabled by default; optional `tools` allowlist, per-call `model` override, `thinking`, `cwd`, and `systemPrompt`. Compact collapsed activity funnel with `(N inner)` codemode badge; `Ctrl+O` expanded view shows run parameters, full tool activity with nested `codemode` scripts + inner call tree, failure diagnostics, full Markdown report (with temp-file persistence past the 50 KB parent cap), and usage footer. Tests: `tests/subagent/run.sh` |
| [opencode-go-auto](extensions/opencode-go-auto/) | Cost-aware virtual model `opencode-go/auto` — routes each request across DeepSeek V4.1 Flash (default, and `high` at 100K+ context), Claude Haiku 5.5 (`high` below 100K context), MiMo V2.6 Pro (429 fallback) and Kimi K3.1 Pro (`:max` only). Thinking level is a budget dial: `low`, `medium`, `high`, `max`. Use `/go-auto` for the tier table. Benchmarks and tuning knobs in its [README](extensions/opencode-go-auto/README.md) |

### Tools

Standalone programs that are **not** agent capabilities and are not loaded by pi. They
ship here for convenience and are wired into pi (if at all) by a thin extension.

```
tools/
└── pi-sessions/
    ├── pi-sessions.py      # local session browser (uv script, stdlib only)
    └── install.sh          # symlink to ~/bin + systemd --user service
```

`pi-sessions` is a user-facing web UI, not something the agent runs, so it lives here
rather than in `skills/`. The `/pi-sessions` extension only starts the service and opens
the page. Install it with:

```bash
$REPO/tools/pi-sessions/install.sh            # ~/bin symlink + systemd user service
$REPO/tools/pi-sessions/install.sh --no-service
```

### Shared modules

Code used by more than one extension goes in `lib/` — plain `.ts` modules with named
exports, imported by extensions but never loaded by pi as extensions:

```
lib/
└── uv-guard.ts           # uv policy: checkUvCommand, uvCommandPrefix, interceptedCommandsPath, sshModeRequested
```

`lib/uv-guard.ts` is the **only** copy of the uv policy. `extensions/uv.ts` imports it as
`../lib/uv-guard.ts`; `ssh.ts` (in the separate `ssh-servers` repo) imports it as
`~/.pi/agent/lib/uv-guard.ts`, which is a symlink back into this repo. Update it here once
and both consumers pick up the change.

### Creating a New Extension

1. Create a new file under `extensions/`: `extensions/my-extension.ts`
2. Export a default function that receives `ExtensionAPI`:

```typescript
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export default function (pi: ExtensionAPI) {
  pi.registerCommand("hello", {
    description: "Say hello",
    handler: async (args, ctx) => {
      ctx.ui.notify(`Hello ${args || "world"}!`, "info");
    },
  });
}
```

See the [pi extensions documentation](https://github.com/badlogic/pi-coding-agent/blob/main/docs/extensions.md) for full details.

## Installation

Symlink the repo directories into `~/.pi/agent/` so pi auto-loads everything. This way, adding a new extension or skill to the repo automatically makes it available in pi.

```bash
REPO=/path/to/pi-coding-agent-skills

# Replace existing directories with symlinks
rm -rf ~/.pi/agent/extensions    # back up any standalone extensions first!
rm -rf ~/.pi/agent/lib
ln -s $REPO/extensions ~/.pi/agent/extensions
ln -s $REPO/lib ~/.pi/agent/lib
ln -s $REPO/intercepted-commands ~/.pi/agent/intercepted-commands

# Skills are linked individually so opt-in skills (marimo-pair) stay opt-in
mkdir -p ~/.pi/agent/skills
ln -sfn $REPO/skills/uv-python ~/.pi/agent/skills/uv-python
ln -sfn $REPO/skills/pi-web-access ~/.pi/agent/skills/pi-web-access
ln -sfn $REPO/skills/socratic-tutor ~/.pi/agent/skills/socratic-tutor
```

> **Note:** `~/.pi/agent/skills/` is populated with one symlink per skill rather than a single symlink to `$REPO/skills`, so opt-in skills like `marimo-pair` are not auto-loaded everywhere (see [Opt-In Skills](#opt-in-skills)).

> **Note:** The `intercepted-commands` symlink is required by the `uv` extension, which resolves shim paths relative to `__dirname/../intercepted-commands`. Without it, the PATH-based interception won't work.

> **Note:** `lib/` holds shared modules that are imported by extensions but are **not** extensions themselves — pi never loads it directly. `lib/uv-guard.ts` is the single copy of the uv policy, shared by `extensions/uv.ts` (via `../lib/uv-guard.ts`) and by `ssh.ts` in the separate `ssh-servers` repo (via `~/.pi/agent/lib/uv-guard.ts`). The symlink keeps both import paths pointing at this repo, so the policy is maintained in exactly one place.

### pi-web-access setup

The `pi-web-access` skill ships an idempotent installer for the web-search
provider configuration. After symlinking the repo, run:

```bash
~/.pi/agent/skills/pi-web-access/scripts/install.sh
```

It renders `web-search.json` into the pi config dir, copies the `get-web-key.sh`
resolver and `web-keys-status.sh` helper, and creates `web-search-keys.env` from
a template (never overwriting existing keys). See
[skills/pi-web-access/SKILL.md](skills/pi-web-access/SKILL.md) and the
[provider matrix](skills/pi-web-access/reference/providers.md).

Secrets stay in `web-search-keys.env`; `web-search.json` holds only `!command`
references to the resolver, so it is safe to copy between machines.

### pi-sessions setup

`tools/pi-sessions/` ships a single-file local web UI for the session JSONL files
under `~/.pi/agent/sessions/`. Install it from the repo (the `tools/` directory is
not symlinked into `~/.pi/agent/`, so use `$REPO`):

```bash
$REPO/tools/pi-sessions/install.sh            # ~/bin + systemd user service
$REPO/tools/pi-sessions/install.sh --no-service
```

The repo stays the single source of truth — `~/bin/pi-sessions` is just a
symlink, and the running service loads the script from this repo. Open
<http://127.0.0.1:8787/> or run `/pi-sessions` in pi. See
[extensions/pi-sessions.ts](extensions/pi-sessions.ts).

> **Note:** `tools/` is deliberately not symlinked into `~/.pi/agent/` — pi only
auto-loads `extensions/`, `skills/`, `prompts/`, and `themes/`. The `/pi-sessions`
extension finds the app by relative path from its own location in this repo.

If you have non-repo extensions (e.g., `omarchy-system-theme.ts`), move them to a separate directory and reference them in `settings.json`:

```json
{
  "extensions": ["/home/pmalla/.pi/agent/extensions-local/omarchy-system-theme.ts"]
}
```

## License

MIT
