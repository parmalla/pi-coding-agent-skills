# Subagent extension

Multi-file pi directory extension (`index.ts` entry point; pi discovers `extensions/*/index.ts`). Pi loads `index.ts` directly — no `package.json`, build step or `node_modules` needed. Never re-add `extensions/subagent.ts` alongside this directory: pi would load both and register `subagent` twice.

The tool registers with **`exposure: "model-only"`**: the model can call `subagent` directly (including several parallel tool calls in one turn), but `codemode` scripts and `ctx.executeTool("subagent", ...)` cannot call it. This keeps every subagent run a top-level tool card rather than hiding runs inside a `codemode` call tree.

## Module map

| File | Responsibility |
|---|---|
| `index.ts` | Thin `ExtensionAPI` wiring, per-instance live-run registry, session hooks and render dispatch |
| `config.ts`, `types.ts`, `params.ts` | Constants, persisted details/result types and TypeBox schema |
| `plan.ts` | Pure parameter validation, tool allowlist and child argv planning |
| `lifecycle.ts` | Pure immutable process finite-state machine (`transitionLifecycle(state, event) → { state, effects }`) |
| `runner.ts` | Side-effect executor for lifecycle effects: spawn, pipes, timers, abort/shutdown, serial dispatch queue and single settlement |
| `protocol.ts` | Child JSONL reducer: tool events, assistant turns/messages, assistant vs nested/compaction usage split, `agent_settled` and UTF-8 stderr tail |
| `tracker.ts` | Tool-call state, codemode `details.calls` correlation, `models.*` pseudo-calls, storage caps and final record settlement |
| `finalize.ts` | Terminal status precedence, inline caps and `0o600` temp persistence of full reports |
| `process.ts` | Pi invocation lookup, process-tree kill, Linux start-time-verified SIGKILL watchdog, orphan watcher and stale temp cleanup |
| `text.ts`, `activity.ts`, `records.ts` | Text/ANSI/grapheme helpers, collapsed activity funnel, tool record formatting/legacy `toolLog` adaptation |
| `render/` | `renderCall`, collapsed card, `Ctrl+O` expanded cache/view and shared `HangingText` |

## Process state machine

Phases: `created → spawning → running → (aborting | draining) → finalizing → settled`.

Key invariants:

1. **One settlement path:** every resolution enters `finalizing` and reaches `settled` via `FINALIZED`; flush, cleanup and record settlement run before resolving.
2. **Serial, reentrant-safe events:** stream, process and timer callbacks dispatch events through one FIFO queue. `onUpdate` callbacks that abort synchronously cannot corrupt an active transition.
3. **Single kill on abort:** `spawning`/`running` `ABORT` enters `aborting` and emits `kill` once; repeated aborts and aborts during `draining` are no-ops. Therefore a late signal during post-exit stdout drain cannot turn a completed child into `aborted`.
4. **Bounded abort and drain:** abort arms a kill timer whose timeout force-kills and finalizes; `exit` arms a drain timer so a grandchild holding stdout open cannot hang the tool forever. All timers are owned by the lifecycle and cleared on finalization.
5. **Flush before destroy:** every finalization flushes `StringDecoder` and the trailing non-newline buffer exactly once before streams are destroyed. Stderr also uses a `StringDecoder` so split multi-byte UTF-8 sequences are not corrupted.
6. **No work after settlement:** `onUpdate` exceptions are caught, shutdown suppresses further updates, late callbacks are ignored, and stream/abort listeners and the detached parent-death watcher are cleaned up.

## Protocol and record invariants

- Final report text comes from the last assistant `message_end` (never stale earlier-turn preamble text).
- `agent_settled.aborted` is authoritative for child-level abort when present; parent-requested abort is tracked separately by the lifecycle.
- Card `details` totals sum assistant `message_end` usage plus nested `toolResult` and `compaction_end` usage (all numeric-coerced).
- At settlement, assistant usage is grouped by child `${provider}/${responseModel ?? model}` and recorded to the parent session with `pi.appendUsage()` (`kind: "subagent"`). Nested `toolResult` usage and compaction `result.usage` are cross-model/non-assistant amounts that pi natively buckets under `Tools/summaries`, so they are summed once and returned on the outer tool result's `usage` field — never attributed to an unrelated assistant model, and never double-counted.
- If `pi.appendUsage` is unavailable or a model bucket throws (for example a stale session runtime after forced teardown), only the uncommitted assistant buckets are also returned on `result.usage` as an exact fallback.
- `note` on usage entries is a sanitized, surrogate-safe short task label stored as JSONL metadata only (pi 1.12 does not render `note` for `kind: "subagent"`). `/session` merges usage by model key, so child usage merges with the parent row when both use the same model.
- Card footer shows turns, tool counts, `↑in ↓out`, `$cost` when positive, `R…`/`W…` cache counts when positive, and duration.
- Real `tool_execution_end` status/duration beats codemode snapshots; final snapshots still complete non-ended and `models.*` records and may backfill error text. Final settlement guarantees zero `running` statuses in returned `details.toolCalls`, including synthesized inner records.

## Tests

From the repo root:

```bash
tests/subagent/run.sh
```

Runs `node --test` lifecycle/plan tests and an in-pi (`pi --mode json -p -ne -e`) suite with scripted real child processes, abort/drain/shutdown/truncation cases and real `pi-tui` render comparisons against golden output captured from the original single-file extension.
