/**
 * opencode-go/auto — a cost-aware virtual model for the OpenCode Go catalog.
 *
 * One selectable model, four physical choices. DeepSeek V4.1 Flash is the
 * default: it is 6th of 29 models on a benchmark+cost blend of the Go catalog,
 * has the widest monthly allowance on Go ($100), zero-data-retention pricing,
 * ~225 output tokens/s, and costs about $0.00046 per request. Everything else
 * is rationed: the escalation models have 3-7x smaller monthly allowances and
 * cost 1.7-60x more per request.
 *
 * The virtual thinking level is the budget dial, not a reasoning budget:
 *   low    -> flash at low effort        (cheap/fast)
 *   medium -> flash at max effort        (default, cheap and good)
 *   high   -> Haiku 5.5 below 100K ctx, else flash at max effort (hard bugs)
 *   max    -> Kimi K3.1 Pro            (frontier, ~60x flash; explicit only)
 *
 * Automatic escalation never goes past `high`: it needs a strong prompt signal,
 * a stalled tool loop, or a failed request. Rate limits are infrastructure, not
 * difficulty: they retry the same model three times (1s/2s/4s backoff) and only
 * then step to another quota pool — `mimo-v2.6-pro` first for `strong`/`max`,
 * `mimo-v2.6-flash` for `low`/`medium` — never silently to the cheap fallback
 * from an explicit high/max turn. Tool follow-ups and normal retries stay
 * sticky on the model that handled the turn so prompt caches and thinking
 * signatures stay valid, except that a `strong` turn crossing 100K context
 * hands off to flash at max effort (Haiku's input price jumps 5x there) and
 * accepts the single prompt-cache miss. Compaction summaries and other `direct`
 * requests go to flash. Router state lives on the session branch and resets
 * each user turn.
 *
 * Contributor models (Muse Spark, Iceman) are deliberately excluded: their
 * discount is paid for by training on your prompts and code.
 *
 * See README.md for the numbers, sources, and how to retune the policy.
 */

import type { Message } from "@earendil-works/pi-ai";
import type { ExtensionAPI, ExtensionContext, ModelRoute, ModelRouteRequest } from "@earendil-works/pi-coding-agent";

const PROVIDER = "opencode-go";
const VIRTUAL_ID = "auto";

/** Only clear, expensive-looking work justifies a pre-emptive upgrade. */
const AUTO_ESCALATE_ON_HARD_PROMPTS = true;
/** Haiku 5.5's input price jumps 5x at 100K tokens; flash stays flat. */
const HAIKU_TIER_BOUNDARY = 100_000;

type ThinkingLevel = "low" | "medium" | "high" | "max";
type Tier = "fast" | "default" | "strong" | "frontier";

type ChoiceId = "fast" | "default" | "strong" | "strongLong" | "frontier" | "fallback";

interface Choice {
	modelId: string;
	thinkingLevel: ThinkingLevel;
	/** Approximate Go input/output price per 1M tokens, for the command output. */
	price: string;
	why: string;
}

/**
 * Physical models, all from the same provider (one credential, one quota
 * family). Prices are the off-peak Go prices cached in models-store.json.
 */
const CHOICES: Record<ChoiceId, Choice> = {
	fast: {
		modelId: "deepseek-v4.1-flash",
		thinkingLevel: "low",
		price: "$0.15/$0.60",
		why: "short answers, formatting, lookups; 225 tok/s",
	},
	default: {
		modelId: "deepseek-v4.1-flash",
		thinkingLevel: "max",
		price: "$0.15/$0.60",
		why: "DeepSWE 74.2, TB2.1 74.5, GPQA 89.8, $100/mo allowance",
	},
	strong: {
		modelId: "claude-haiku-5-5",
		thinkingLevel: "max",
		price: "$0.10/$0.50",
		why: "SWE-bench Pro 64.8, TB4 36.36 vs flash 19.7; only below 100K ctx",
	},
	strongLong: {
		modelId: "mimo-v2.6-pro",
		thinkingLevel: "high",
		price: "$0.435/$0.87",
		why: "429 fallback for strong/frontier; 100K+ ctx goes to flash:max (flat 1M pricing)",
	},
	frontier: {
		modelId: "kimi-k3.1-pro",
		thinkingLevel: "max",
		price: "$2/$10",
		why: "TB4 65.7 (best on Go), DeepSWE 75.5, SciCode 60.8, GPQA 94.2; $15/mo allowance",
	},
	fallback: {
		modelId: "mimo-v2.6-flash",
		thinkingLevel: "high",
		price: "$0.14/$0.28",
		why: "separate quota pool for rate-limit retries; $60/mo allowance",
	},
};

/** Order used when a model disappears from a refreshed catalog. */
const FALLBACK_CHAIN: ChoiceId[] = ["default", "fallback", "strongLong", "strong", "frontier"];

/**
 * Where a rate-limited turn goes once same-model retries are exhausted. The
 * first rung stays in the capability class the user chose, so an explicit
 * `high`/`max` turn is not silently downgraded to the cheap fallback.
 */
const OVERLOAD_LADDER: Record<ChoiceId, ChoiceId[]> = {
	fast: ["fallback"],
	default: ["fallback"],
	strong: ["strongLong", "fallback"],
	strongLong: ["fallback"],
	frontier: ["strongLong", "fallback"],
	fallback: [],
};
/** Rungs a turn may move down `OVERLOAD_LADDER` before it sticks for the turn. */
const MAX_RATE_LIMIT_STEPS = 2;

const HARD_SIGNALS: RegExp[] = [
	/\b(architect(ure|ural)?|system design|design doc|redesign|cross[- ]cutting|refactor (across|the whole|entire))\b/i,
	/\b(race condition|deadlock|concurrency|thread safety|memory leak|segfault|use[- ]after[- ]free|heisenbug|flaky (test|tests|build))\b/i,
	/\b(root cause|post[- ]mortem|deep (review|audit|investigation)|security (review|audit)|threat model|cryptograph)\b/i,
	/\b(database migration|schema migration|distributed (system|transaction|consensus)|consensus protocol)\b/i,
	/\b(think hard|be exhaustive|investigate why|figure out why|prove correctness)\b/i,
];

const OVERLOAD = /\b(429|502|503|504|rate.?limit|quota|overload(ed)?|capacity|temporarily unavailable|timeout|timed out)\b/i;
const CONTEXT_ERROR = /\b(context (length|window|overflow)|too many tokens|maximum context|prompt is too long)\b/i;
/** Same-model retries before a rate-limited turn steps to another quota pool. */
const OVERLOAD_RETRIES = 3;
/**
 * Exponential-ish backoff before each same-model retry. A Vertex/Anthropic 429
 * is usually a short-window quota, so retrying instantly mostly burns attempts;
 * the last value is reused for any retries beyond the array.
 */
const RATE_LIMIT_BACKOFF_MS = [1_000, 2_000, 4_000];

function sleep(ms: number, signal?: AbortSignal): Promise<void> {
	return new Promise((resolve, reject) => {
		if (signal?.aborted) {
			reject(signal.reason ?? new Error("aborted"));
			return;
		}
		const onAbort = () => {
			clearTimeout(timer);
			reject(signal?.reason ?? new Error("aborted"));
		};
		const timer = setTimeout(() => {
			signal?.removeEventListener("abort", onAbort);
			resolve();
		}, ms);
		signal?.addEventListener("abort", onAbort, { once: true });
	});
}

interface AutoState {
	choice: ChoiceId;
	/** Number of automatic upgrades already used on this user turn. */
	escalations: number;
	/** Same-model retries already spent on rate-limit errors this turn. */
	rateLimitRetries?: number;
	/** How many rungs down `OVERLOAD_LADDER` this turn has moved. */
	rateLimitSteps?: number;
}

type AutoRequest = ModelRouteRequest<AutoState>;

/** Informational only: the authoritative record is each assistant message. */
let lastDecision = "no request routed yet";

function lastUserText(messages: readonly Message[]): string {
	for (let i = messages.length - 1; i >= 0; i--) {
		const message = messages[i];
		if (message.role !== "user") continue;
		const content = message.content;
		if (typeof content === "string") return content;
		if (Array.isArray(content)) {
			return content
				.map((block) => (block && typeof block === "object" && "text" in block ? String((block as { text: unknown }).text) : ""))
				.join("\n");
		}
	}
	return "";
}

/** Characters of model-visible payload in one message, including tool calls. */
function messageChars(message: Message): number {
	const content = (message as { content?: unknown }).content;
	let chars = 0;
	if (typeof content === "string") chars += content.length;
	else if (Array.isArray(content)) {
		for (const raw of content) {
			if (!raw || typeof raw !== "object") continue;
			const block = raw as { type?: string; text?: unknown; thinking?: unknown; name?: unknown; arguments?: unknown };
			if (typeof block.text === "string") chars += block.text.length;
			if (typeof block.thinking === "string") chars += block.thinking.length;
			if (typeof block.name === "string") chars += block.name.length;
			if (block.arguments !== undefined) {
				try {
					const serialized = JSON.stringify(block.arguments);
					if (serialized) chars += serialized.length;
				} catch {
					// Circular arguments: the content estimate is still useful.
				}
			}
			// Image blocks are mostly base64 payload; budget them as ~1K tokens.
			if (block.type === "image") chars += 4_000;
		}
	}
	return chars;
}

/**
 * Usage from the latest completed response already covers the whole prompt plus
 * that response, so estimate only the messages appended after it (tool results,
 * serialized tool calls, user blocks). That makes a tool loop crossing 100K
 * visible on the very next request instead of one response later.
 */
function contextTokens(messages: readonly Message[]): number {
	let appendedChars = 0;
	for (let i = messages.length - 1; i >= 0; i--) {
		const message = messages[i];
		const usage = (message as { usage?: { input?: number; cacheRead?: number; cacheWrite?: number; output?: number } }).usage;
		if (message.role === "assistant" && usage) {
			const used = (usage.input ?? 0) + (usage.cacheRead ?? 0) + (usage.cacheWrite ?? 0) + (usage.output ?? 0);
			return used + Math.round(appendedChars / 4);
		}
		appendedChars += messageChars(message);
	}
	return Math.round(appendedChars / 4);
}

/** A turn is stalled when the same tool call repeats or tools keep erroring. */
function stalled(messages: readonly Message[]): boolean {
	const lastUser = messages.findLastIndex((message) => message.role === "user");
	const turn = messages.slice(lastUser + 1);
	const calls: string[] = [];
	for (const message of turn) {
		if (message.role !== "assistant" || !Array.isArray(message.content)) continue;
		for (const raw of message.content) {
			const block = raw as { type?: string; name?: string; arguments?: unknown };
			if (block?.type === "toolCall") calls.push(`${block.name ?? "?"}:${JSON.stringify(block.arguments ?? {})}`);
		}
	}
	const recent = calls.slice(-6);
	if (recent.length >= 3) {
		const newest = recent[recent.length - 1];
		if (recent.filter((call) => call === newest).length >= 3) return true;
	}
	const results = turn.filter((message) => message.role === "toolResult").slice(-6);
	return results.length >= 3 && results.filter((message) => (message as { isError?: boolean }).isError).length >= 3;
}

function hardSignal(text: string): boolean {
	return HARD_SIGNALS.some((pattern) => pattern.test(text.slice(0, 8000)));
}

function tierForLevel(level: string | undefined): Tier {
	switch (level) {
		case "off":
		case "minimal":
		case "low":
			return "fast";
		case "high":
		case "xhigh":
			return "strong";
		case "max":
			return "frontier";
		default:
			return "default";
	}
}

function choiceForTier(tier: Tier, tokens: number): ChoiceId {
	switch (tier) {
		case "fast":
			return "fast";
		// At the 100K boundary Haiku's input price jumps 5x, so the strong tier
		// routes to the flat-priced flash at max effort instead.
		case "strong":
			return tokens >= HAIKU_TIER_BOUNDARY ? "default" : "strong";
		case "frontier":
			return "frontier";
		default:
			return "default";
	}
}

/** One upgrade step, capped at `strong`: the frontier is never automatic. */
function escalate(choice: ChoiceId, tokens: number): ChoiceId {
	switch (choice) {
		case "fast":
			return "default";
		case "default":
		case "fallback":
			// At or above the boundary this resolves to `default` again: the strong
			// tier is flash there, so there is nothing left to upgrade to.
			return choiceForTier("strong", tokens);
		default:
			return choice; // strong/strongLong/frontier: stay put
	}
}

/**
 * Landing on the cheap `default` from `default`/`fallback` is not an upgrade:
 * at the 100K boundary `strong` resolves to `default`, so such a turn must not
 * spend its one automatic escalation to stay on the same cheap model.
 */
function spendsEscalation(from: ChoiceId, to: ChoiceId): boolean {
	if (from === to) return false;
	return !(to === "default" && (from === "default" || from === "fallback"));
}

function choiceFromModelId(modelId: string | undefined): ChoiceId | undefined {
	if (!modelId) return undefined;
	return (Object.keys(CHOICES) as ChoiceId[]).find((id) => CHOICES[id].modelId === modelId);
}

/** Resolve a choice, degrading through cheap models if the catalog changed. */
function routeChoice(request: AutoRequest, ctx: ExtensionContext, choiceId: ChoiceId, state?: AutoState): ModelRoute<AutoState> {
	const order = [choiceId, ...FALLBACK_CHAIN.filter((id) => id !== choiceId)];
	for (const id of order) {
		const choice = CHOICES[id];
		const model = ctx.modelRegistry.find(PROVIDER, choice.modelId);
		if (model) {
			lastDecision = `${request.thinkingLevel ?? "medium"} / ${request.reason} -> ${PROVIDER}/${choice.modelId}:${choice.thinkingLevel}`;
			const result: ModelRoute<AutoState> = { model, thinkingLevel: choice.thinkingLevel };
			if (state) result.state = state;
			return result;
		}
	}
	throw new Error(`opencode-go/auto: none of the routed models are in the catalog (${order.join(", ")})`);
}

export default function (pi: ExtensionAPI) {
	pi.registerVirtualModel<AutoState>({
		provider: PROVIDER,
		id: VIRTUAL_ID,
		name: "Auto (cost-aware)",
		thinkingLevels: ["low", "medium", "high", "max"],
		// Smallest limits of the routed set; after the first response Pi uses the
		// physical model's own limits.
		contextWindow: 1_000_000,
		maxTokens: 65_536,
		async route(request, ctx) {
			// Compaction summaries and other out-of-loop work: always the cheap model.
			if (request.reason === "direct") return routeChoice(request, ctx, "default");

			const tokens = contextTokens(request.messages);
			const baseTier = tierForLevel(request.thinkingLevel);

			// A new user turn decides the budget for the whole turn, then stays sticky.
			if (request.reason === "user") {
				let tier = baseTier;
				if (AUTO_ESCALATE_ON_HARD_PROMPTS && tier === "default" && hardSignal(lastUserText(request.messages))) {
					tier = "strong";
				}
				const choice = choiceForTier(tier, tokens);
				return routeChoice(request, ctx, choice, { choice, escalations: 0 });
			}

			const state = request.state;

			if (request.reason === "retry" && request.failed) {
				const error = request.failed.message?.errorMessage ?? "";
				const escalations = state?.escalations ?? 0;

				// A quota/overload error is an infrastructure problem, not a hard task:
				// never spend an escalation on it. Upstream 429s are usually short-lived,
				// so retry the same model first, keeping the prompt cache warm.
				if (OVERLOAD.test(error)) {
					const current = state?.choice ?? choiceForTier(baseTier, tokens);
					const retries = state?.rateLimitRetries ?? 0;
					if (retries < OVERLOAD_RETRIES) {
						await sleep(RATE_LIMIT_BACKOFF_MS[Math.min(retries, RATE_LIMIT_BACKOFF_MS.length - 1)], request.signal);
						return routeChoice(request, ctx, current, {
							choice: current,
							escalations,
							rateLimitRetries: retries + 1,
							rateLimitSteps: state?.rateLimitSteps ?? 0,
						});
					}

					// Still limited: step down the ladder for this tier. An explicit
					// high/max turn lands on a strong model (MiMo V2.6 Pro), not on the
					// cheap fallback, and the downgrade is announced.
					const steps = state?.rateLimitSteps ?? 0;
					const ladder = OVERLOAD_LADDER[current] ?? [];
					const next = steps < MAX_RATE_LIMIT_STEPS && ladder.length > 0 ? ladder[Math.min(steps, ladder.length - 1)] : current;
					if (next !== current) {
						ctx.ui.notify(
							`opencode-go/auto: ${CHOICES[current].modelId} rate-limited, switching to ${CHOICES[next].modelId}`,
							"warning",
						);
					}
					return routeChoice(request, ctx, next, {
						choice: next,
						escalations,
						rateLimitRetries: 0,
						rateLimitSteps: next === current ? steps : steps + 1,
					});
				}

				if (error && !CONTEXT_ERROR.test(error) && escalations < 1) {
					const current = state?.choice ?? choiceForTier(baseTier, tokens);
					const next = escalate(current, tokens);
					if (next !== current) {
						return routeChoice(request, ctx, next, {
							choice: next,
							escalations: spendsEscalation(current, next) ? escalations + 1 : escalations,
						});
					}
				}
			}

			// A cheap model spinning on the same failing tool call is a capability
			// signal, even when the newest user message reads like a simple follow-up.
			if (stalled(request.messages) && (state?.escalations ?? 0) < 1) {
				const current = state?.choice ?? choiceForTier(baseTier, tokens);
				const next = escalate(current, tokens);
				if (next !== current) {
					const escalations = state?.escalations ?? 0;
					return routeChoice(request, ctx, next, {
						choice: next,
						escalations: spendsEscalation(current, next) ? escalations + 1 : escalations,
					});
				}
			}

			// 100K is Haiku's price cliff: its input price jumps 5x there. Do not stay
			// sticky on it mid-turn — hand the turn to flash at max effort instead and
			// accept the single prompt-cache miss. The handoff is recorded in state,
			// so it happens once, and the overload retries above still win.
			if (request.reason === "continuation" || request.reason === "retry") {
				const active = state?.choice ?? choiceFromModelId(request.previous?.model?.id);
				if (active === "strong" && tokens >= HAIKU_TIER_BOUNDARY) {
					ctx.ui.notify(
						`opencode-go/auto: 100K context, switching ${CHOICES.strong.modelId} -> ${CHOICES.default.modelId}:${CHOICES.default.thinkingLevel}`,
						"info",
					);
					return routeChoice(request, ctx, "default", { choice: "default", escalations: state?.escalations ?? 0 });
				}
			}

			// Sticky: preserve the prompt cache and thinking signatures.
			if (state) return routeChoice(request, ctx, state.choice, state);
			if (request.previous?.model) {
				const known = choiceFromModelId(request.previous.model.id);
				if (known) return routeChoice(request, ctx, known);
				return { model: request.previous.model, thinkingLevel: request.previous.thinkingLevel ?? "high" };
			}
			return routeChoice(request, ctx, choiceForTier(baseTier, tokens));
		},
	});

	pi.registerCommand("go-auto", {
		description: "Show opencode-go/auto tiers, costs, the last routing decision and the 100K context switch",
		handler: async (_args, ctx) => {
			const lines = [
				`${PROVIDER}/${VIRTUAL_ID}: low=fast flash, medium=default flash, high=strong below 100K ctx, max=frontier`,
				`  >=100K ctx on high -> default ${CHOICES.default.modelId}:${CHOICES.default.thinkingLevel} (Haiku input price 5x above 100K)`,
				...Object.entries(CHOICES).map(([id, choice]) => `  ${id.padEnd(11)} ${choice.modelId.padEnd(22)} ${choice.price.padEnd(15)} ${choice.why}`),
				`Last: ${lastDecision}`,
			];
			ctx.ui.notify(lines.join("\n"), "info");
		},
	});
}
