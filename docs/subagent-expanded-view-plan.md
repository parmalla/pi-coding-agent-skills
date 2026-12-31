# Plan: Subagent Expanded View (`Ctrl+O`)

**Scope (historical):** Originally written for `extensions/subagent.ts`. That single file has since been split into the `extensions/subagent/` directory extension: `index.ts` (registration/render wiring), `runner.ts` + `lifecycle.ts` (process FSM), `protocol.ts` + `tracker.ts` (JSONL reduction and tool/codemode correlation), `finalize.ts`, and `render/*`.

**Current automated tests:** `tests/subagent/run.sh` is the maintained, reproducible test suite (golden render comparisons captured from pre-split `subagent.ts`, lifecycle transition invariants, fake-child process/abort/drain/truncation tests, and in-pi `pi-tui` rendering). Earlier verification counts below are preserved as historical notes from the original implementation, not counts from the current suite.

**Status:** Phases 1–3 implemented. Collapsed view keeps the `E → A → D` funnel + 12-row budget (now fed top-level structured summaries + `(N inner)` codemode badge).

**Verified pi 1.12 child-stream correlation (source-inspected & live-tested):** inner tools executed via `codemode` emit normal `tool_execution_start` / `tool_execution_update` / `tool_execution_end` events carrying **`parentToolCallId` = the `codemode` `toolCallId`** and `toolCallId` = `<codemodeId>/<n>`. While an inner call is running, codemode `details.calls` entries use placeholder `id: "<codemodeId>/?"` (replaced by the real inner `toolCallId` only on completion), `args` is a `previewArgs` **string**, and `models.*` calls inside codemode appear in `details.calls` with `status: "ok"` and **no** `tool_execution_start` event. Implementation uses `parentToolCallId` (with `<codemodeId>/` id-prefix fallback when the field is absent — never guessing from active-codemode count alone so direct top-level calls running alongside a codemode are never mis-nested), matches named placeholder entries against unconsumed same-name inner children (unnamed placeholders fall back to start order, never stealing a differently named child), normalizes `ok → done`, and synthesizes stable records for `models.*` pseudo-calls. Per-call durations `<100ms` display as `<0.1s`.

---

## 1. Goals and Non-Goals

### Goals

1. **Full transparency of one subagent run** when the user presses `Ctrl+O`: exact task, exact run configuration (model, thinking level, tool allowlist, cwd overrides), full tool activity (including what happened *inside* `codemode`), complete Markdown report, error/stderr diagnostics on failure, and usage/cost footer.
2. **Nothing important cut out when there is space.** Consistent with the user's standing preference:
   - The task prompt stays 100% visible (already true in `renderCall`; never repeat or truncate it).
   - Tool commands and file paths **wrap with hanging indent**, never hard-truncated mid-regex or mid-path.
   - The report renders in full Markdown.
3. **Make `codemode` legible.** Today `codemode` and its inner tool calls appear as an indistinguishable flat list (`grep`, `read`, `grep`, …). In expanded view a `codemode` call should show its script and nest the inner tool calls beneath it with per-call status/duration.
4. **Pi-native look & feel.** Look like pi's own `bash`, `read`, `grep`, and `codemode` cards — same Box shell, same theme color roles, same tool argument phrasing, same expand/collapse keybinding hints.
5. **Cheap to re-render on every streamed update and theme change.** No full Markdown re-lex on every inner tool event; no broken component caches.

### Non-Goals (out of scope for this plan)

- Changing collapsed view's layout or its 12-row budget (collapsed stays as-is, consuming the same upgraded metadata).
- Background jobs, steering, follow-ups, persistent sessions (one-shot foreground architecture unchanged).
- Interactive scrolling panels, overlays, or `/subagents` fleet inspectors inside expanded view (pi's native scrollback handles scrolling).
- Storing full tool output blobs inside `details` (keeps session JSONL small; see §7 Storage Budget).

---

## 2. Learnings That Shape This Design

### A. What we observed in screenshots

- **Full prompt in `renderCall` works well.** Screenshot `03-02-22.jpg` showed full task text wrapping cleanly above the expanded result inside the green tool `Box`. Since `renderCall` and expanded `renderResult` render inside the **same `ToolExecutionComponent` Box**, we must **not** repeat the task text in `renderResult` (avoid duplication).
- **Old persisted `toolLog` strings survive reloads.** Any formatting stored as strings in old session files must still render acceptably — keep a render-time adapter for legacy `toolLog: string[]`.
- **Flat `codemode` + inner tool lines confuse the reader.** In `03-02-22.jpg` a `codemode` script doing parallel `grep`/`read` produced `grep /uv-guard/`, `grep /checkUvCommand/` lines right below it that looked like sibling calls made by the agent itself.
- **No chopped report in collapsed — expanded must be whole and clearly delimited.** Expanded should have a clear section boundary between tool activity and the final report.

### B. Verified pi 1.12 TUI internals (from binary source inspection & 3-model review)

| Fact | Implication for expanded view |
|---|---|
| `ToolExecutionComponent` wraps `renderCall` + `renderResult` in `Box(1, 1, bgFn)` with `paddingX = outputPad` (default `1`). Child `render(width)` receives outer width minus `2 * outputPad`. | Use inner components with `paddingX = 0` (`new Text(text, 0, 0)`, `new Markdown(text, 0, 0, mdTheme)`). Never add our own outer 2-space margin like collapsed did — `Box` already pads. |
| `Box.applyBg()` pads every child line to full width and wraps it in `theme.bg("toolSuccessBg" \| "toolErrorBg" \| "toolPendingBg")`. If a line contains `\x1b[0m` (full reset) mid-line (e.g. from `truncateToWidth` clipping), the remaining padding cells lose the background color ("notch"). | **Zero `truncateToWidth` calls inside expanded view.** Use `Text` wrapping (`wrapTextWithAnsi`) everywhere. Nothing should be width-clipped with `\x1b[0m` inside expanded cards. |
| `theme.fg` closes with `\x1b[39m` (or `\x1b[22;39m` for `dim`); `theme.bold` closes with `\x1b[22m`. It does not reset bg. | Theme color strings composed inside each other are safe as long as no `\x1b[0m` is inserted. Use distinct color roles for hierarchy (`toolTitle`, `accent`, `muted`, `dim`, `toolOutput`, `error`, `warning`). |
| `Text` (`paddingX = 0`) normalizes `\t` to 3 spaces and wraps with `wrapTextWithAnsi` to the supplied width, caching `cachedLines` when text and width are unchanged. | `Text` is safe for long commands and paths — they wrap cleanly instead of overflowing. Still run `sanitize()` on untrusted strings (`stderr`, `errorMessage`) to strip control sequences. |
| `Markdown` (`class Markdown` in pi-tui) caches `cachedLines` and incrementally reuses `lexedBlocks` / `blocks`. `md.setText(text)` only clears line caches, **keeping block-lex caches**. `md.invalidate()` also clears `blocks` and `defaultStylePrefix` (theme-dependent). | Reuse **one** `Markdown` instance for the report. Update its text with `md.setText(...)` when text changes, and rely on pi's component `invalidate()` on theme changes. Constructing `new Markdown(...)` on every `onUpdate` throws away block caches (measured issue in review). |
| `Container` caches `childLines` via `renderChildLines(this.children, width, this.childLines)` — unchanged child references + unchanged order skip child re-renders. `container.clear()` or rebuilding a fresh `Container` discards that cache. | Reuse `context.lastComponent` (`Container` or small custom cache holder) across `renderResult` calls. Keep stable child component instances per tool call and update them via `Text.setText` only when that call's line changes. |
| `context` on `renderCall`/`renderResult` provides: `lastComponent` (previous component for **that** slot), `state` (shared across `renderCall` and `renderResult`), `isPartial`, `expanded`, `isError`, `durationMs`, `keyHint(action, description)`, `invalidate()`. Pi docs specify: keep slot-local caches on `lastComponent` and reserve `context.state` for cross-slot data. | Keep expanded `renderResult` cache keyed by its slot's `lastComponent` (not `context.state`). Use `context.keyHint("app.tools.expand", "to collapse")` so the footer respects user keybinding remaps (verified keybinding id: `"app.tools.expand"`, default `ctrl+o`, description `"Toggle tool output"`). |
| `codemode` result `details` has shape `{ calls: [...] }` (verified in `executeCodemode` snapshot): each entry has `id` (set to inner `outcome.toolCall.id` on completion), `name`, `args` (already `previewArgs(args)`), `status` (`"running" \| "done" \| "error" \| "cancelled"`), `durationMs`, and optional `error`. Codemode also emits inner `tool_execution_start` events on stdout. | We can build a **true nested tree** from JSON events rather than guessing from string order, and deduplicate inner calls that appear both as top-level stream events and inside `details.calls`. |

---

## 3. Proposed Visual Anatomy

Default Box shell (keep `renderShell` default — inherits pi's green/red/yellow status background and padding automatically; do **not** use `renderShell: "self"`).

Inside one expanded card (top-to-bottom):

1. **Status & model header** (from `renderResult`)
2. **Run parameters strip** (only non-default values shown, one line wrapped in `dim`; omit line entirely if nothing overridden)
3. **Tool activity tree** (`Spacer(1)` above; section label `Tool activity (N calls)` in `dim`)
   - Flat calls rendered with pi-native phrasing
   - `codemode` calls rendered with script preview/full code block + indented inner calls beneath
4. **Error / diagnostics block** (only on `failed` or `aborted`, `Spacer(1)` above)
5. **Report section** (`Spacer(1)`, label `Report` in `dim`, then full `Markdown` report)
6. **Usage footer** (`Spacer(1)`, stats line + collapse hint)

Note: the **full task prompt and `model:`/`tools:` meta** remain rendered above this by `renderCall` (unchanged from current `renderCall`, which shows full `args.task` unclipped).

### Color & typography roles

| Element | Theme role / style |
|---|---|
| Status icon (`✓`, `✗`, `⏳`, `⊘` for aborted) | `success` / `error` / `warning` / `muted` |
| `subagent` label | `toolTitle` + `bold` |
| Status word & ` · model` | `muted` |
| Param strip (`thinking: high`, `tools: read, grep`, `cwd: …`) | `dim` |
| Section labels (`Tool activity (12)`, `Report`) | `dim` |
| Tool verb (`read`, `grep`, `edit`) | `toolTitle` + `bold` (mirrors pi built-in renderers) |
| Primary argument (`/pattern/` for grep, command for bash, path for read) | `accent` for grep pattern (pi convention), `toolOutput` or default for bash/read |
| Tree guide lines (`├─ `, `└─ `, `│  `) | `dim` |
| Inner call summary, durations, status notes | `muted` / `dim` |
| Error text | `error` (sanitized) |
| Usage footer | `dim` |

---

## 4. Mockups

Conventions below: lines are inside pi's default tool `Box` (`1`-space padding on each side; background color omitted in ASCII). Indentation shown is relative to the `Box` content start. Width markers show column budgets.

### 4.1 Success — mixed direct tools + `codemode` with inner calls (width ~110)

````text
subagent
Find every reference to `uv-guard.ts` or `checkUvCommand` across the repo and report which files import or
depend on them. Keep raw grep dumps to yourself and return only a concise summary.
model: opencode-go/deepseek-v4.1-flash
✓ subagent completed · opencode-go/deepseek-v4.1-flash

Tool activity (5 calls · 2 codemode)

grep /uv-guard/ in .
grep /checkUvCommand/ in .
read ~/Work/pi-coding-agent-skills/extensions/uv.ts

codemode · 2.1s · 3 inner calls
  ```ts
  const [g1, g2] = await Promise.all([
    tools.grep({ pattern: "uv-guard", path: "/home/pmalla/Work/pi-coding-agent-skills" }),
    tools.grep({ pattern: "checkUvCommand", path: "/home/pmalla/Work/pi-coding-agent-skills" }),
  ]);
  return { g1: g1.length, g2: g2.length };
  ```
  ├─ grep /uv-guard/ in ~/Work/pi-coding-agent-skills                  0.4s
  ├─ grep /checkUvCommand/ in ~/Work/pi-coding-agent-skills            0.4s
  └─ read ~/Work/pi-coding-agent-skills/lib/uv-guard.ts                0.1s

Report

**Where `lib/uv-guard.ts` and `checkUvCommand` live**
- `lib/uv-guard.ts` — defines the policy: `checkUvCommand`, `uvCommandPrefix`, …

**Real code dependents (imports)**
- `extensions/uv.ts` — the only in-repo importer: `import { checkUvCommand, … } from "../lib/uv-guard.ts"`.
- External: `ssh.ts` in the `ssh-servers` repo imports the same symlinked module.

3 turns · 5 tool calls (3 inside codemode) · ↑12000 ↓800 · $0.0027 · 7.8s · Ctrl+O to collapse
````

> Note on the ```` ```ts ```` block above: in real TUI this renders via pi-tui `Markdown` as a styled code block (indented inside the activity block), not raw backticks. To avoid nested-Markdown layout width math, `codemode` script blocks are rendered by a **dedicated `Markdown` child component** (`new Markdown("```ts\n" + code + "\n```", indentPadding, 0, mdTheme)`) added to the outer `Container`. `Markdown` handles width wrapping and code-block styling natively.

### 4.2 Full long bash command in expanded view — wrap, never chop (width ~80)

```text
✓ subagent completed · opencode-go/deepseek-v4.1-flash

Tool activity (3 calls)

$ grep -n "function getToolListError\|function isToolModifier\|function applyToolModifiers"
  /tmp/pistrings.txt; sed -n "$(grep -n 'function getToolListError' /tmp/pistrings.txt |
  cut -d: -f1),+60p" /tmp/pistrings.txt | head -20                          1.2s
read ~/Work/pi-coding-agent-skills/extensions/subagent.ts                   0.1s

✗ $ tail -n 5 ~/.pi/agent/pi-debug.log (failed · exit 1)                    0.2s

Report
…full Markdown…
```

- Every tool call occupies its own wrapped block; continuation lines align with a 2-space hanging indent under the tool text (`indent = 2` in `Text` paddingX or prefix spacing — see §6 rules).
- Optional right-aligned per-call duration is **dropped in favor of inline dim suffix** (`  1.2s`) so it never fights wrapping or triggers right-column whitespace gaps (same lesson as mock option F).

### 4.3 Running (`isPartial`) — live progress before completion

```text
⏳ subagent running · opencode-go/deepseek-v4.1-flash
thinking: low

Tool activity (4 calls so far · 1 running)

✓ read ~/Work/pi-coding-agent-skills/AGENTS.md                              0.2s
✓ grep /subagent/ in ~/Work/pi-coding-agent-skills/extensions               0.3s
⏳ bash: npm test -- --runInBand                                            (running · 4.2s)
  $ npm test -- --runInBand

Report
(running — report appears here when the subagent finishes)
```

- Tool rows for completed calls in `muted`/`dim`; active call(s) highlighted with the static `warning` icon `⏳` (matches the subagent running header icon; expanded view re-renders on events rather than animating a timer).

### 4.4 Failure — diagnostics block with sanitized stderr (width ~100)

```text
✗ subagent failed · opencode-go/deepseek-v4.1-flash

Tool activity (2 calls)

read ~/Work/pi-coding-agent-skills/extensions/subagent.ts                   0.1s
✗ bash: bash run-tests.sh                                                   4.1s

Diagnostics
exit code 2 (or signal / stopReason: error / timeout — whichever applies)
Error: Provider returned 429 rate limit after retries (from last assistant stopReason error)

stderr (last 2 KB):
  error: command failed with exit code 2
  …sanitized stderr tail…

Report
Partial report text before failure (if any) — or dim `(no final report produced)`.

3 turns · 2 tool calls · ↑8200 ↓410 · $0.0019 · 14.2s · Ctrl+O to collapse
```

### 4.5 Narrow terminal (~62 cols) — wrapping without truncation

```text
✓ subagent completed · opencode-go/deepseek-v4.1-flash

Tool activity (2 calls)

$ sed -n '426420,426470p' /tmp/pistrings.txt; grep -n
  "parsed.thinking\|thinking.parsed" /tmp/pistrings.txt | head -20
read ~/Work/pi-coding-agent-skills/extensions/uv.ts

Report
**Where `lib/uv-guard.ts` lives**
- `lib/uv-guard.ts` — defines the policy…

2 turns · 2 tool calls · ↑4.2k ↓310 · 4.1s · Ctrl+O to collapse
```

---

## 5. Structured Data Model (`details`)

Replace flat `toolLog: string[]` as the primary representation with structured records, keeping `toolLog` optional or derived so **old persisted session files still render**.

```ts
interface ToolCallRecord {
  id: string;                    // toolCallId from child JSON stream (unique per call)
  name: string;                  // e.g. "bash", "read", "grep", "codemode"
  summary: string;               // clean one-line pi-style summary (full detail, sanitized)
  rawArgs?: Record<string, unknown>; // compact args for expanded formatting (omit huge fields, see §7)
  script?: string;               // for codemode only: full script source (capped at e.g. 20 KB)
  status: "running" | "done" | "error" | "cancelled";
  isError?: boolean;
  durationMs?: number;
  error?: string;                // short failure detail (rendered dim on failed rows when present)
  innerCalls?: ToolCallRecord[]; // populated for codemode calls (storage-capped at 256: first 64 + last 192)
  innerToolCount?: number;       // real inner tool executions (excludes models.* pseudo-calls)
  omittedInnerCalls?: number;    // inner rows omitted from stored innerCalls by storage cap
}

interface SubagentDetails {
  status: "running" | "completed" | "failed" | "aborted";
  model?: string;
  thinking?: string;             // effective thinking level if known/requested
  cwd?: string;                  // only when params.cwd was overridden
  toolsOverride?: string[];      // only when params.tools was explicitly passed
  toolCalls: ToolCallRecord[];   // TOP-LEVEL calls only (codemode inner calls live in innerCalls)
  toolCount?: number;            // total real tool calls incl. inner tools, excl. wrappers and models.*
  toolInnerCount?: number;       // inner real tool executions (keeps footer consistent after top cap)
  reportTruncated?: boolean;     // true when inline reportText was truncated (drives fallback notice)
  turns: number;
  input: number;
  output: number;
  cost: number;
  contextTokens: number;
  durationMs: number;
  exitCode?: number | null;
  signal?: string | null;
  stopReason?: string;
  error?: string;                // human-readable failure summary
  stderrTail?: string;           // last ~4 KB of raw stderr (sanitized at render time)
  fullReportPath?: string;       // set when report exceeded 50 KB cap and was saved to temp file
  isError?: boolean;

  /** @deprecated legacy persisted sessions only — adapter converts to ToolCallRecord[] */
  toolLog?: string[];
}
```

### Legacy adapter (keeps existing sessions readable after upgrade)

`getToolRecords(d: SubagentDetails): ToolCallRecord[]`:
- If `Array.isArray(d.toolCalls)` → return `d.toolCalls` (filtering invalid items defensively).
- Else if `Array.isArray(d.toolLog)` → map each non-empty normalized string to `{ id: "legacy-" + i, name: inferredVerb, summary: normalizeToolLine(str), status: d.status === "completed" ? "done" : "done" }` using our existing `normalizeToolLine` (so old `codemode {"code":...}` cards still render `codemode: …` lines cleanly).
- `formatUsage` uses `d.toolCount ?? (records.length + innerCount)` with guards — never throws on `null`/`undefined`.

---

## 6. Capture & Correlation Rules in `execute()`

Currently `execute()` only listens to `tool_execution_start` and `message_end`. To populate `toolCalls` with statuses, durations, and nested codemode calls:

1. Maintain a `Map<string, ToolCallRecord & { startedAt: number }>` keyed by `toolCallId`, and `topLevelIds: string[]` preserving stream order.
2. **`tool_execution_start`**: create record via a new `buildToolRecord(id, name, args)` helper (produces `summary`, `script`, and structured `rawArgs` — see §7). Append to map + `topLevelIds` **tentatively** (it may later be identified as a codemode inner call).
3. **`tool_execution_update`**:
   - For `codemode`, read `partialResult?.details?.calls` if present: update matching records' `status` and merge `innerCalls` list (see dedup below). Throttle `onUpdate` to at most ~5 Hz (200 ms interval timer or last-emit timestamp check) so parallel codemode scripts with hundreds of inner calls don't flood parent TUI renders (addresses the quadratic `onUpdate` concern from review).
4. **`tool_execution_end`**:
   - Update record `status` (`isError` ? `"error"` : `"done"`), `durationMs` (from event `durationMs` or `Date.now() - startedAt`), `isError`.
   - **Codemode correlation & dedup**:
     - Read `event.result?.details?.calls` (array of `{ id, name, args, status, durationMs, error }`).
     - Build `innerIds = new Set(calls.map(c => c.id).filter(Boolean))`.
     - Remove any `id` in `innerIds` from top-level `topLevelIds` (and delete or keep in map but skip rendering via `parentId` field — simplest: maintain `parentOf = new Map<string, string>()` mapping inner `toolCallId` → codemode `toolCallId`; when building `details.toolCalls` filter `!parentOf.has(id)`).
     - Populate codemode record's `innerCalls` ordered by codemode's `details.calls` order. For any already-received inner `toolCallId` whose details (like error text or real `tool_execution_start` args) are richer than codemode's `previewArgs`, merge them by `id`.
     - **Fallback while codemode is still running or if `id` didn't match** (e.g. inner events arrived before `record.id` was assigned): inner `tool_execution_start` events whose `toolCallId` falls between codemode's start and end that remain unmatched:
       - If **exactly one** codemode call is currently active (or was the only active codemode over that inner call's lifetime), attach to that codemode via `parentOf`.
       - If **multiple** codemode calls are running concurrently and the id cannot be matched to `details.calls`, keep ungrouped inner calls out of top-level only when matched; otherwise leave at top level (safe fallback — never drops a call from view).
   - On child process `close`/`exit`/`finish`: any records still in `"running"` status are marked `"done"` (if child succeeded) or `"cancelled"` (if aborted/failed) so no stale spinner is left in expanded view.
5. Emit `onUpdate` on `tool_execution_end` for `codemode` and regular tools (throttled), and on final return.

### Usage counting clarity (implemented)

- `turns` = assistant `message_end` count (unchanged).
- `toolCount` = **real tool executions**: top-level non-codemode tool calls + real inner tool calls (`innerToolCount`), excluding `codemode` wrappers themselves (no double counting) and excluding `models.*` pseudo-calls (model invocations, rendered in the inner tree but not tool executions).
  - Label: `${turns} turns · ${total} tool calls${innerTotal ? ` (${innerTotal} via codemode)` : ""}`
  - Example: `3 turns · 5 tool calls (3 via codemode)` — 2 direct tool calls + 3 inner tool calls = 5, zero double counting.
- Children whose `parentToolCallId` belongs to a **non-`codemode`** tool (or unknown parent) stay top-level in `details.toolCalls` and in `toolCount` — never dropped.
- Late authoritative inner `tool_execution_end` events (`endedIds`) and post-exit settle (`streamDone`) are never overwritten by older codemode snapshot statuses/durations.

---

## 7. Per-Tool Summary & Detail Rules (Expanded)

All strings pass through `sanitize()` (strips CSI/OSC sequences and control chars, converts `\t` → spaces) and **never** go through `truncateToWidth` in expanded mode.

| Tool | Collapsed summary (also in `details`) | Expanded detail rendering |
|---|---|---|
| `bash` | `$ <command one-liner>` | `$ <full command>` inside `Text` with 2-space hanging indent; preserve multiline commands cleanly; if `args.timeout` add `dim` `(timeout Ns)` suffix. |
| `read` | `read <path>` | Pi-native `read <shortenHome(path)>` + line range suffix when `offset`/`limit` present (e.g. `:10-69` in `muted`). |
| `grep` | `grep /<pattern>/` | Pi-native `grep` + `accent` `/<pattern>/` + ` in <shortenHome(path ?? ".")>` + `(glob)` / `limit N` when present. |
| `find` / `ls` | `find …` / `ls …` | Pi-native `find <pattern> in <path>` / `ls <path>` (+ `(limit N)` if given). |
| `edit` / `write` | `edit <path>` / `write <path>` | Same as summary, plus `muted` `(N edits)` or `(K bytes)` if present. Do not inline full file contents in tool header (report and pi diff viewers handle diffs separately). |
| `codemode` | `codemode: <first non-empty line> …` plus `(N inner)` badge computed at render time from `innerCalls.length` (omit badge while `0`) | Header row: `codemode` (`toolTitle` bold) + `· N inner calls` (`dim`) + duration. Below it: **full script** rendered via a nested `Markdown` code block ```` ```ts\n...\n``` ```` (up to 20 KB safety cap; if script >20 KB, render first 20 KB with a visible `dim` note `[script truncated to 20 KB — remaining N bytes]`). Below script: inner tool call rows using this same table, prefixed with dim tree guides `├─ ` / `└─ ` (`Text` with `paddingX = 2` for tree indentation; deeper inner calls — not possible since codemode depth is 1 here, but guard anyway). |
| `web_search`, `fetch_content`, MCP tools, other extension tools | `<name> <key args>` | Pi's expanded fallback phrasing: header `name` (`toolTitle` bold), then indented `key: value` lines (`muted`, `Text` wraps them) with values serialized cleanly (`JSON.stringify` non-strings). Skip huge base64/image payloads — render `[image payload]` instead of megabytes of base64 in `rawArgs`. |

### What goes into `rawArgs` (session storage discipline)

- Keep `rawArgs` compact: strings >2 KB inside `rawArgs` (like full `write` content or a giant regex) get replaced with a preview `${slice}… [N bytes]` **inside `rawArgs`** while `summary` keeps the clean one-liner. Exception: `bash.command` and `codemode` `script` stored up to 16–20 KB so full commands are inspectable.
- Top-level `toolCalls` array capped at **500 records** per subagent run (first 100 + last 400 if exceeded, with `omittedToolCalls` count shown in expanded view). Each codemode's stored `innerCalls` array is additionally capped at **256 records** (first 64 + last 192, with `omittedInnerCalls` shown in header count and a dim omission note row), and `innerToolCount` preserves true inner tool totals for the footer. String slices are surrogate-pair safe.
- Collapsed view converts `ToolCallRecord[]` to one-line summary strings for **top-level records only** (`r.name === "codemode" && r.innerCalls?.length ? `${r.summary} (${r.innerCalls.length} inner)` : r.summary`) and keeps using the `E → A → D` funnel + 12-row budget. Inner codemode calls are never flattened into collapsed's top-level log; their count is shown via the render-time `(N inner)` badge (derived from `innerCalls.length`, not baked into `r.summary` at start time).

---

## 8. Truncated Report Persistence (Zero Data Loss on Cap)

Currently `execute()` head-truncates reports at 50 KB (`DEFAULT_MAX_BYTES`) and drops the omitted tail. In expanded view that would show a truncated report.

New rule:
- When `truncateHead(report).truncated` is true:
  - Write full untruncated `report` to a temp file `path.join(os.tmpdir(), `pi-subagent-report-${randomSuffix}.md`)` with mode `0o600`.
  - Store `details.fullReportPath` (sanitized string) on the result.
  - Keep returning the 50 KB capped report in `content[0].text` to the parent model (parent context protection unchanged).
- The same save + `reportTruncated` rule applies when a failed/aborted run's partial `finalText` exceeds the inline report cap (saves `finalText`), so partial reports never truncate silently.
- In expanded view, below the `Markdown` report (all report text is `sanitize()`d at render time so raw CSI/OSC/`\x1b[0m` never reach the terminal):
  - If `fullReportPath` exists on disk: `Full report saved (truncated inline): <path>` (or `Full error output saved: <path>` when only diagnostics hit the cap) + ` (open with read)`.
  - If `reportTruncated` but temp file write failed or file is gone: visible dim fallback notice `Report truncated inline (full temporary report file is unavailable)`.
  - Temp files older than 24h (`pi-subagent-report-*.md`) are opportunistically unlinked on `session_start`.
- On failure where `rawText` is an error diagnostic (legacy sessions without `reportText`): render error as plain `Text` (`theme.fg("error", ...)`), **not** `Markdown`. New runs always separate `reportText` (partial assistant text) from `error` (concise failure summary).

---

## 9. Component Caching, Streaming, and Theme Updates

Goal: `onUpdate` can fire many times per second; expanded view must be cheap and must never go stale on theme change.

### 9.1 `renderCall` (reuse `Text`)

```ts
renderCall(args, theme, context) {
  const text = (context.lastComponent as Text | undefined) ?? new Text("", 0, 0);
  // compute full string with theme.fg(...) and text.setText(...)
  text.setText(fullString);
  return text;
}
```
(`Text.setText` internally clears its line cache; unchanged text stays cached.)

### 9.2 Expanded `renderResult` (reuse `Container`, `Text`s, and one `Markdown`)

Keep a persistent `ExpandedCache` per expanded `renderResult` slot, stored in a module-level `WeakMap<Container, ExpandedCache>` keyed by `context.lastComponent` (created once per expanded `Container` and reused on subsequent `renderResult` calls):

```ts
interface ExpandedCache {
  container?: Container;
  markdown?: Markdown;          // single instance for the report
  toolTextCache: Map<string, Text>; // keyed by stable node id ("call:<toolCallId>", "script:<id>", "inner:<id>")
  paramText?: Text;
  headerText?: Text;
  errorText?: Text;
  usageText?: Text;
  lastSignature?: string;       // cheap structural signature of status/counts/content lengths
  lastTheme?: unknown;          // detect theme object change if needed (defensive)
}
```

Rules:
1. Compute a cheap `signature` from `{ expanded, status, details.turns, toolRecordsVersion (incremented on any record change in details), reportLength + hash/last40chars, fullReportPath, widthHint }`. During pure re-renders with no new data (`ToolExecutionComponent` repainting on unrelated events), `if (cache.container && signature === cache.lastSignature) return cache.container;` returns immediately with **zero work**.
2. When data changes, mutate the cached components **in place**:
   - `headerText.setText(...)` (1 line, `paddingX = 0`).
   - `paramText.setText(...)` (only present if non-empty; remove from container via `removeChild` or rebuild container children list from stable component instances — **do not `new` `Text`/`Markdown` instances for unchanged parts**; `container.children = [...]` reordering of the *same* component instances keeps each child's own `cachedLines` cache, and `Container` re-renders children cleanly via `renderChildLines`).
   - For each visible `ToolCallRecord`, reuse `toolTextCache.get(key)` (`new Text("", 0, 0)` if missing) and call `setText` only when its computed line string differs from its previous text.
   - For `codemode` scripts: cache one `Markdown` per codemode `toolCallId` and call `.setText(fenceBlock)` when script changes.
   - Report `markdown.setText(displayReport)` — preserves incremental `lexedBlocks` cache during streaming.
   - `usageText.setText(theme.fg("dim", statsLine + " · " + context.keyHint("app.tools.expand", "to collapse")))` (note: `context.keyHint` already returns themed string).
3. **Slot-local cache on `lastComponent` (confirmed against pi docs):** `renderCall` and `renderResult` have separate `lastComponent` slots, and `docs/extensions.md` instructs keeping slot-local caches on the returned component instance while reserving `context.state` for cross-slot data. Store `ExpandedCache` in a `WeakMap<Container, ExpandedCache>` keyed by the returned `Container` (`context.lastComponent`). Never use a strong-keyed module-global `Map` (would leak across sessions — `pi-sessions`/session switching); `WeakMap` entries are garbage-collected automatically with the component.
4. **Theme change safety:** pi's `ToolExecutionComponent.invalidate()` re-runs `renderResult` with the current `theme`. If `renderResult` receives a `theme` object different from `cache.lastTheme`, call `cache.container.invalidate()` (propagates `invalidate()` to `Markdown` and `Text` children, clearing theme-dependent `Markdown` caches) and rebuild all text strings via `setText` with the new theme before returning. Set `cache.lastTheme = theme`.

---

## 10. Error, Abort, and Edge-Case Rules

- **Aborted (`status === "aborted"`):** use `warning`-colored `⊘` icon and label `subagent aborted`, not the red `✗` error styling — user pressing Esc is not a crash. Still show completed partial report if present (`details` keeps `rawText` from partial content in collapsed and a `partialReport` field or `result.content` — note: on abort `result.content` currently holds `lastError || "Subagent aborted."` — **fix in execute**: include `finalText` partial report if one exists, or add `details.reportText` field so expanded view always has the latest report independent of error string!).
  - *Important catch from reviewing current `execute()`:* on failure/abort `report` becomes the failure message and overwrites `finalText`. Add `details.reportText` (last assistant `finalText`, separate from `report` diagnostic string) so expanded view can show both diagnostics and partial report cleanly.
- **Expanded branch returns for `d` missing:** fall back to plain `Text` of `result.content` sanitized (current behavior, keep).
- **Large report (`Markdown` height):** render full `Markdown` in expanded — pi's transcript scroll handles large views; no artificial 200-line chop inside expanded view (that's the user's explicit expectation).
- **Thinking blocks:** never include thinking content in report `textOf` (current `textOf` already filters `type === "text"` only — keep that).

---

## 11. Implementation Phases

### Phase 1 — Structured records & report capture (`execute()` + helpers)
- Add `ToolCallRecord` and extend `SubagentDetails` (`toolCalls`, `toolCount`, `reportText`, `thinking`, `toolsOverride`, `exitCode`, `signal`, `stopReason`, `stderrTail`, `fullReportPath`).
- Implement `buildToolSummary(name, args)` returning both collapsed one-liner and clean structured record fields (refactor existing `formatToolCall` logic into it so collapsed and expanded stay consistent).
- Wire `tool_execution_start` / `tool_execution_update` / `tool_execution_end` tracking, codemode `details.calls` correlation + dedup via `parentOf`, throttled `onUpdate` (~5 Hz), and final settle pass marking leftover running records terminal.
- Save full report to temp file when 50 KB cap triggers; record `fullReportPath` and `reportText`.

### Phase 2 — Expanded renderers (`renderCall` + expanded `renderResult`)
- Reuse `context.lastComponent` in `renderCall`.
- Implement `getToolRecords(d)` legacy adapter.
- Implement expanded layout using persistent `ExpandedCache` from a `WeakMap<Container, ExpandedCache>` keyed by `renderResult`'s `context.lastComponent`.
- Implement per-tool `Text` rows, codemode script `Markdown` blocks + `├─`/`└─` inner call rows, error/diagnostics block (sanitized), `Markdown` report, saved-report notice, usage footer with `context.keyHint("app.tools.expand", "to collapse")`.

### Phase 3 — Collapsed view compatibility shim (small)
- Update collapsed `renderResult` to map `getToolRecords(d)` (top-level records only) to summary strings, appending the inner-count badge for codemode calls with inner calls (`${record.summary} (${record.innerCalls.length} inner)`), and keep `E → A → D` + 12-row budget unchanged.

---

## 12. Verification Plan

1. **Automated render harness** (same technique as our funnel stress tests: `pi --mode json -p -ne -e /tmp/test-expanded.ts` importing default export of `extensions/subagent/index.ts` with a mock `pi` (today run via `tests/subagent/run.sh`), calling `renderResult` directly with a realistic ANSI stub `theme` and inspecting component output):
   - Verify expanded rendering returns components whose `.render(width)` produces lines all `visibleWidth(line) <= width` at widths `40, 62, 80, 112, 200`.
   - Assert **no `\x1b[0m` sequence appears in any returned line** (guarantees no Box background notches).
   - Assert long bash commands and full report text appear in full in stripped output (no chopped words, no missing lines).
   - Assert `Markdown.setText` caching path works: repeated `render(width)` with unchanged signature returns identical `cachedLines` array reference; mutating a record updates affected row text.
   - Assert theme-change branch calls `invalidate` and re-themes strings.
   - Assert legacy `toolLog: string[]` details render cleanly, and malformed `details` (`null`, missing arrays, non-string entries) never throw.
2. **Live end-to-end runs** via `pi -p` + JSON inspection:
   - Subagent running parallel `codemode` `Promise.all` inner greps: inspect captured `details.toolCalls` in child stream to confirm inner calls are nested and not duplicated at top level.
   - Subagent forced to produce a >50 KB report: confirm full report temp file exists, `details.fullReportPath` set, and 50 KB returned to parent.
   - Subagent failing with noisy stderr containing ANSI codes: confirm `stderrTail` rendered sanitized in expanded view.
3. **Interactive TUI check** (user `/reload`):
   - Expand/collapse with `Ctrl+O` during a running subagent and after completion.
   - Check narrow split-pane width vs fullscreen width.
   - Switch theme (`/theme` or cycle) while expanded to verify no stale colors.
4. **Multi-model review pass** (completed: 2 reviewers on `deepseek-v4.1-flash` and `kimi-k3.2-flash`): findings fixed and regression-tested — report Markdown render-time sanitization; `HangingText` rewritten to wrap once per block through pi's `wrapTextWithAnsi` (preserves SGR state on all continuation lines and never drops leading-space/CJK lines at narrow widths, with whole-grapheme `fitAnsiLine` guard); `endedIds`/`streamDone` protection against late inner `tool_execution_end` being overwritten; non-`codemode` `parentToolCallId` children kept top-level; `md*` roles + highlight probe in `themeSig`; hashed signature fields (`rawArgs`, `script`, etc.); per-codemode inner storage cap + O(N) placeholder matching; malformed `details` guards (`toolsOverride` non-array, string `cost`, non-string `error`).
5. **Automated results achieved:** 82/82 render checks pass (real pi `Markdown`/`Box`/`getMarkdownTheme()` runtime; widths 3–200; zero `\x1b[0m`; caching & theme-invalidate spies; legacy/malformed details), 39/39 `execute()` checks pass against scripted fake child subprocesses (parallel codemode nesting/dedup, `models.*`, throttling coalescing 30 rapid updates, 0o600 >50 KB temp report, ANSI/OSC stderr sanitization, abort cleanup, late inner end, non-codemode parent children, >50 KB failed partial report), and a live model subagent run verified clean nested `codemode` rendering and collapsed `(N inner)` badge.

---

## 13. Confirmed Decisions (Locked Before Implementation)

1. **`codemode` script display in expanded view — Option A (confirmed by user):** render the full script in a syntax-highlighted `Markdown` code block (up to the 20 KB safety cap, with an explicit truncation note beyond that). No script-on-demand-only mode.
2. **Collapsed log with structured records — Option A (confirmed by user):** collapsed shows top-level records only (inner `codemode` calls are never flattened into collapsed) and appends a render-time inner-count badge to codemode summaries when `innerCalls.length > 0`, e.g. `codemode: … (3 inner)`. Inner calls are nested in expanded view only.
3. **Cache location — resolved via pi `docs/extensions.md`:** keep expanded `renderResult` cache slot-local, keyed by `renderResult`'s `context.lastComponent` in a `WeakMap<Container, ExpandedCache>`. Do **not** use `context.state.expanded` (`context.state` is documented for cross-slot `renderCall`/`renderResult` sharing, whereas `lastComponent` is per-slot).
4. **Status icons (confirmed by user):** running (subagent header and active tool calls) uses static `⏳` in `warning`; aborted uses `⊘` in `warning` with label `subagent aborted`.
