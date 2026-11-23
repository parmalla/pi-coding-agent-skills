# opencode-go/auto

A [virtual model](https://pi.dev/docs/virtual-models) that picks a physical model
from the OpenCode Go catalog on every request. It registers `opencode-go/auto`,
so it uses the same credential as the rest of the catalog and appears in
`/model`, `--model`, and model cycling.

**Policy in one line:** DeepSeek V4.1 Flash is cheap and good, so it gets
everything by default; stronger models are rented, not owned.

## Use it

```bash
pi --model opencode-go/auto:medium        # default: flash at max effort
pi --model opencode-go/auto:low          # fast/cheap flash
pi --model opencode-go/auto:high         # strong tier
pi --model opencode-go/auto:max          # frontier tier, expensive
pi --list-models auto                    # verify registration without a request
```

In the TUI: `/model` → `opencode-go/auto`, `/thinking` → the budget dial,
`/go-auto` → the tier table and the last routing decision. `/session` shows the
cost broken down per physical model. Nothing in `settings.json` was changed;
add `"defaultModel": "auto"` there (keeping `"defaultProvider": "opencode-go"`)
if you want it as the startup default.

The virtual thinking level is a **budget dial**, not a reasoning budget:

| Level | Physical model / effort | When |
|---|---|---|
| `low` | `deepseek-v4.1-flash:low` | short answers, formatting, lookups |
| `medium` | `deepseek-v4.1-flash:max` | the default for real coding work |
| `high` | `claude-haiku-5-5:max` below 100K context, `deepseek-v4.1-flash:max` at/above 100K | hard bugs, deep reviews |
| `max` | `kimi-k3.1-pro:max` | explicit "money is no object" turns |

Automatic signals (strong prompt keywords, a stalled tool loop, a failed
request) can raise a turn from `low`/`medium` to **`high` at most**. `max` is
never reached automatically. `high` is Haiku 5.5 only while the context fits
under 100K tokens; at 100K Haiku's input price jumps 5x, so the `strong` tier
routes to `deepseek-v4.1-flash:max` instead of `mimo-v2.6-pro:high`. A `strong`
turn that crosses the boundary mid-turn hands off on its next continuation or
retry, pays the single prompt-cache miss, and stays on flash for the rest of
the turn. Rate-limit/overload errors never spend an escalation: the turn
retries the same model three times, with a 1s/2s/4s backoff, and only then
steps to another quota pool — `mimo-v2.6-pro` first for `high`/`max`,
`mimo-v2.6-flash` for `low`/`medium` — announcing the downgrade, then sticks on
that model for the rest of the turn. So a transient upstream 429 (e.g. Vertex
quota on the previous frontier model) no longer silently drops an explicit
`max` turn to the cheapest model. Other tool follow-ups and normal retries
stay sticky on the model that handled the turn, preserving prompt caches and
thinking signatures. Compaction summaries (`direct` requests) always go to
flash. Router state lives on the session branch, resets on every user turn, and
survives forks and compaction.

## The numbers

Catalog snapshot: `~/.pi/agent/models-store.json`, 32 `opencode-go` chat models
(Nov 11, 2026). Prices are the Go off-peak prices per 1M input/output tokens;
Go doubles DeepSeek prices at peak. The monthly allowance is the more important
number for an agent: it is what actually runs out first.

| Model | Input / output | Cache read | Monthly allowance | Retention |
|---|---|---|---|---|
| `deepseek-v4.1-flash` | $0.15 / $0.60 | $0.003 | **$100** | ZDR (agreement through Nov 30, 2026; needs Global region) |
| `claude-haiku-5-5` | $0.10 / $0.50 (5x above 100K ctx) | $0.01 | $15 | 30 days |
| `mimo-v2.6-pro` | $0.435 / $0.87 (flat to 1M) | $0.003625 | $15 | 0 days |
| `mimo-v2.6-flash` | $0.14 / $0.28 | $0.0028 | $60 | 0 days |
| `kimi-k3.1-pro` | $2 / $10 | $0.20 | $15 | 0 days |

Independent-ish benchmark blend of the Go catalog ("the opencode go model
league", 29 models ranked on benchmarks *and* cost, Oct 20, 2026). `cover` is
how many of the eight benchmarks the model has results for:

| Model | Rank | DeepSWE | TB 2.1 | SciCode | AA-LCR | GPQA-D | SWE-bench Pro | TB 4.0 | Est. $/req | Cover |
|---|---|---|---|---|---|---|---|---|---|---|
| `deepseek-v4.1-flash` | 6/29 | 74.2 | 74.5 | 51.9 | 84 | 89.8 | — | 19.7 | $0.00046 | 7/8 |
| `claude-haiku-5-5` | 7/29 | — | — | 55.0 | 82.7 | 89.6 | **64.8** | 36.36 | $0.00078 | 5/8 |
| `mimo-v2.6-pro` | 4/29 | 71.9 | 67.8 | 60.9 | 86.3 | — | — | 31.31 | $0.00092 | 5/8 |
| `mimo-v2.6-flash` | 8/29 | 67.9 | 76.4 | 51.3 | 74.3 | — | — | 24.24 | $0.00040 | 5/8 |
| `gemini-4-argon` (former `max`) | 20/29 | **77.9** | 57.7 | **61.8** | 79.7 | **96.4** | — | **57.58** | $0.02830 | 6/8 |

That league predates Kimi K3.1 Pro, Qwen4 Max and Hy4, so the frontier choice
was re-decided on BenchmarkList model data (retrieved Nov 17, 2026). Same
benchmark names, but again different harnesses — read rows, not cells:

| Model | DeepSWE 1.1 | TB 4.0 | SciCode | GPQA-D | AA-LCR | AA Intelligence | $/M in–out | Go allowance |
|---|---|---|---|---|---|---|---|---|
| `kimi-k3.1-pro` | 75.5 | **65.7** | 60.8 | 94.2 | 86.3 | 46 | $2 / $10 | $15 |
| `kimi-k3` | 69.0 | 21.5 | 59.5 | 92.9 | **88.7** | 57.1* | $3 / $15 | $15 |
| `glm-5.3` | 69.0 | 41.9 | 59.0 | 91.7 | 79.7 | 45 | $1.4 / $4.4 | **$100** |
| `grok-4.7` | 71.0 | 37.6 | 57.8 | — | — | 35 | $2 / $6 | $15 |
| `qwen3.8-max` | 57.5 | 17.0 | 53.2 | 92.8 | 80.3 | 33.6 | $2 / $6 | $15 |
| `qwen4-max` | — | — | — | — | — | 43 | $1.5 / $4.5 | $15 |
| `gpt-6-luna` | 66.6 | 16.4 | 54.6 | 86.4 | 83.3 | 27.8 | $0.1 / $0.5 | $15 |
| `mimo-v2.6-pro` | 71.9 | 34.9 | 60.9 | — | 86.3 | 29.9 | $0.435 / $0.87 | $15 |
| `claude-haiku-5-5` | 51.6 | 39.2 | 55.0 | 84.5 | 82.7 | 36.2 | $0.1 / $0.5 | $15 |
| `gemini-4-argon` | 77.9 | 57.4 | 61.8 | — | 79.7 | 50.4 | $2 / $10 | $30 |

\*AA re-runs the Intelligence Index across versions, so Kimi K3's 57.1 is not
comparable to K3.1 Pro's 46 (different index build and sampling date). TB 4.0
is the column that separates the frontier candidates: K3.1 Pro is rank 3 of 41
and the only Go model above 65, while Qwen3.8 Max, TB 2.1 specialists and the
`luna` models collapse on it. Qwen4 Max has no independent coding results yet,
only AA's Intelligence Index 43.

**Caveats:** these scores come from different harnesses and reasoning efforts
(DeepSeek's own card uses its Minimal harness at max effort, Vals/AA use their
own scaffolds), so compare columns within a table, not absolute numbers across
tables. The league used the September V4.1 Flash checkpoint; DeepSeek shipped a
1017 checkpoint on Oct 17 with better first independent numbers (TB4 31.82 vs
19.7, SciCode 55.9 vs 51.9) and Go does not say which one it serves. Go prices,
allowances and the model list also change faster than benchmarks — re-check
before retuning.

Other signals used:

- Artificial Analysis measures DeepSeek V4.1 Flash at **Intelligence Index 40
  (6th of 113)**, **~212 output tokens/s (4th of 113)**, ~1.19 s TTFT, and
  $0.18 blended per 1M tokens. Its own model card reports DeepSWE v1.1 74.2,
  Terminal-Bench 2.1 90.6, GPQA-D 90.9, Codeforces 3471 — ahead of Claude
  Opus 5 and GPT-5.6 Sol on several agentic evals at a tiny fraction of price.
- Head-to-head, V4.1 Flash beats MiMo V2.6 Pro on DeepSWE (74.2 vs 71.9),
  Terminal-Bench 2.1 (90.6 vs 89.9) and Agents' Last Exam, while MiMo Pro wins
  Terminal-Bench 4.0 (34.9 vs 31.2), CyberGym (94 vs 88.1), SEC-bench Pro
  (66.3 vs 62.8) and SciCode. So MiMo Pro is **complementary**, not simply
  better: it is the long-context/hard-agentic alternative, and it is slower
  (55 tok/s vs 225 tok/s, ~7.0 s vs ~3.1 s per Go call).
- Claude Haiku 5.5 is the value escalation: SWE-bench Pro 64.8 and TB4 36.36 at
  ~$0.00078/request, but its input price jumps 5x at 100K tokens. Hence the
  `HAIKU_TIER_BOUNDARY` switch: at/above 100K, `high` becomes
  `deepseek-v4.1-flash:max` (which has a $100/month allowance) instead of Haiku
  or MiMo Pro. `mimo-v2.6-pro` is kept only as the 429 fallback for
  `strong`/`frontier`, where its flat 1M-context pricing still helps.
- Kimi K3.1 Pro replaced Gemini 4 Argon as `:max` after Argon kept failing on
  Go: Vertex `429 RESOURCE_EXHAUSTED` on ordinary turns and `400 Corrupted
  thought signature` when its signed thinking blocks were replayed. K3.1 Pro is
  served through the OpenAI-compatible (Moonshot) path with
  `reasoning_content`, so it has neither failure mode. It keeps Argon's $2/$10
  price, is rank 3 of 41 on TB 4.0 (65.7 vs Argon's 57.4) and rank 1 of 38 on
  HLE w/ tools (70%), at DeepSWE 75.5 vs 77.9 and SciCode 60.8 vs 61.8. Costs:
  the Go allowance drops from $30 to $15/month and AA measures it slower per
  long task (~31 tok/s, 38.7 min per Intelligence Index task) than Flash —
  acceptable for a tier that is only reached on explicit `:max`. A first
  tool-using turn in pi took ~9 s, so ordinary requests are not slow.
- The fallback if the $15 allowance is too tight is `glm-5.3`: $100/month, 7x
  the headroom, at $1.4/$4.4, but TB 4.0 41.9 and DeepSWE 69 are a clear step
  down. Qwen4 Max is newer but has no independent coding benchmarks yet.
- codingplans.dev's Go measurements (20-28 calls per model) put flash at
  ~3.1 s/call and $0.0088 for 20 calls, versus 7.0 s/call and $0.0112 for
  MiMo Pro, 8.2 s/call and $0.365 for Grok 4.7.

### Deliberately excluded

- **Contributor models** (`muse-spark-1.3-contributor` league rank 2,
  `muse-spark-1.2-contributor` rank 5, `iceman-contributor-free`): their
  discount is explicitly exchanged for permission to train on your prompts
  *and the code the agent reads*; OpenCode blocks them by default unless the
  workspace enables data-training endpoints. Great value, wrong default for a
  coding agent on private repos.
- **Free/limited models** (`beam-free` league rank 3, `longcat-2.5-free`,
  `minimax-m3.1-flash` when it was free): `beam-free` has DeepSWE 43.3 and TB4
  4.04, is text-only, limited by region and time, and retains 30 days;
  `longcat-2.5-free` has 0/8 benchmark coverage. Free is not worth a wrong
  answer in an agent loop, and flash is already ~$0.0005/request.
- **Expensive mid-tier models** (`glm-5.3` $0.01516/req, `qwen3.8-max`
  $0.01854/req, `kimi-k3` $0.03060/req, `grok-4.7` $0.01775/req): their
  benchmark profiles do not beat the chosen escalations by enough to justify
  the 20-60x multiplier and the $15/month allowance.

### Why this shape

The community rule of thumb for Go is "route through the cheap model first and
escalate only when it gets stuck; do not escalate preemptively, that is how you
burn the allowance in an hour". This router follows it: `medium` is flash for
the whole turn, escalation is capped at one step per user turn (plus the strong
keyword pre-emption, which you can disable with
`AUTO_ESCALATE_ON_HARD_PROMPTS = false`), and the expensive tiers are always an
explicit `/thinking` choice.

## Tuning

Edit `index.ts`:

- `CHOICES` — the physical model and effort for each tier; `routeChoice()`
  degrades through `FALLBACK_CHAIN` if a catalog refresh removes a model.
- `HARD_SIGNALS` — conservative prompt patterns that pre-emptively go to `high`.
- `OVERLOAD` / `CONTEXT_ERROR` — retry classification.
- `OVERLOAD_RETRIES` / `RATE_LIMIT_BACKOFF_MS` — same-model retries before a
  rate-limited turn moves, and the wait before each one.
- `OVERLOAD_LADDER` / `MAX_RATE_LIMIT_STEPS` — where a still-rate-limited turn
  goes; the first rung stays in the capability class that was chosen.
- `HAIKU_TIER_BOUNDARY` — the 100K token price cliff: at/above it the `strong`
  tier resolves to `default` (flash at max effort), and a mid-turn `strong`
  continuation/retry hands off to flash, accepting one prompt-cache miss.
- `AUTO_ESCALATE_ON_HARD_PROMPTS` — set `false` for strictly failure-driven
  escalation.

`/reload` picks up edits. If you change the chosen models, re-check the Go
pricing page: allowances and peak/off-peak prices change more often than
benchmarks.

## Sources (retrieved Nov 11, 2026; frontier re-check Nov 17, 2026)

- Go pricing, allowances, privacy, model list — <https://opencode.ai/docs/console/go/>; per-model allowance and effort support — `https://opencode.ai/inference/go/v1/models`
- Benchmark + cost league of the Go catalog (Oct 20) — <https://nahuelgenchi.com/software/opencode-go-model-league/>
- Frontier benchmark rows — <https://benchmarklist.com/models/moonshotai-kimi-k3.1-pro/>, <https://benchmarklist.com/models/z-ai-glm-5.3/>, <https://benchmarklist.com/models/grok-4.7/>, <https://benchmarklist.com/models/qwen-qwen3.8-max/>, <https://benchmarklist.com/models/openai-gpt-6-luna/>, <https://benchmarklist.com/models/xiaomi-mimo-v2.6-pro/>, <https://benchmarklist.com/models/claude-haiku-5-5/>, <https://benchmarklist.com/models/google-gemini-4-argon/>
- Artificial Analysis Intelligence Index and per-task cost/speed — <https://artificialanalysis.ai/models/kimi-k3-1-pro>, <https://artificialanalysis.ai/models/qwen4-max>
- Per-call Go cost/latency measurements — <https://codingplans.dev/data/research/opencode-go/results.csv>
- DeepSeek V4.1 Flash model card — <https://huggingface.co/deepseek-ai/DeepSeek-V4.1-Flash>
- DeepSeek V4.1 Flash 1017 refresh — <https://huggingface.co/deepseek-ai/DeepSeek-V4.1-Flash-1017>
- Artificial Analysis comparisons — <https://artificialanalysis.ai/models/comparisons/deepseek-v4-1-flash-vs-claude-fable-5-1>, <https://artificialanalysis.ai/models/comparisons/mimo-v2-6-pro-vs-muse-spark-1-3>
- Head-to-head evals — <https://llm-stats.com/models/compare/deepseek-v4.1-flash-vs-mimo-v2.6-pro>, <https://anotherwrapper.com/tools/llm-pricing/deepseek-v4.1-flash/mimo-v2.6-pro>
- Benchmark percentiles — <https://benchmarklist.com/models/deepseek-deepseek-v4.1-flash/>
- Community "cheap first, escalate on failure" — <https://www.devanshtiwari.com/blog/opencode-go-model-routing-guide>
- Pi virtual models — `docs/virtual-models.md`; router example — `examples/extensions/jev-router.ts`
