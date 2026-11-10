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
 *   high   -> Haiku 5.5 / MiMo V2.6 Pro  (hard debugging, hard reviews)
 *   max    -> Gemini 4 Argon            (frontier, ~60x flash; explicit only)
 *
 * Automatic escalation never goes past `high`: it needs a strong prompt signal,
 * a stalled tool loop, or a failed request. Tool follow-ups and retries stay
 * sticky on the model that handled the turn so prompt caches and thinking
 * signatures stay valid. Compaction summaries and other `direct` requests go
 * to flash. Router state lives on the session branch and resets each user turn.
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
/** Haiku 5.5's input price jumps 5x above 100K tokens; MiMo Pro stays flat. */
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
		why: "flat 1M-context pricing, SciCode 60.9, TB4 31.31",
	},
	frontier: {
		modelId: "gemini-4-argon",
		thinkingLevel: "high",
		price: "$2/$10",
		why: "best hard-task scores: TB4 57.58, DeepSWE 77.9, GPQA 96.4; ~60x cost",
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

const HARD_SIGNALS: RegExp[] = [
	/\b(architect(ure|ural)?|system design|design doc|redesign|cross[- ]cutting|refactor (across|the whole|entire))\b/i,
	/\b(race condition|deadlock|concurrency|thread safety|memory leak|segfault|use[- ]after[- ]free|heisenbug|flaky (test|tests|build))\b/i,
	/\b(root cause|post[- ]mortem|deep (review|audit|investigation)|security (review|audit)|threat model|cryptograph)\b/i,
	/\b(database migration|schema migration|distributed (system|transaction|consensus)|consensus protocol)\b/i,
	/\b(think hard|be exhaustive|investigate why|figure out why|prove correctness)\b/i,
];

const OVERLOAD = /\b(429|502|503|504|rate.?limit|quota|overload(ed)?|capacity|temporarily unavailable|timeout|timed out)\b/i;
const CONTEXT_ERROR = /\b(context (length|window|overflow)|too many tokens|maximum context|prompt is too long)\b/i;

interface AutoState {
	choice: ChoiceId;
	/** Number of automatic upgrades already used on this user turn. */
	escalations: number;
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

/** Better than a character estimate when the branch has a completed response. */
function contextTokens(messages: readonly Message[]): number {
	for (let i = messages.length - 1; i >= 0; i--) {
		const usage = (messages[i] as { role?: string; usage?: { input?: number; cacheRead?: number; cacheWrite?: number } }).usage;
		if (messages[i].role === "assistant" && usage) {
			return (usage.input ?? 0) + (usage.cacheRead ?? 0) + (usage.cacheWrite ?? 0);
		}
	}
	let chars = 0;
	for (const message of messages) {
		const content = (message as { content?: unknown }).content;
		if (typeof content === "string") chars += content.length;
		else if (Array.isArray(content)) {
			for (const block of content) {
				if (block && typeof block === "object" && "text" in block) chars += String((block as { text: unknown }).text).length;
			}
		}
	}
	return Math.round(chars / 4);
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
		case "strong":
			return tokens > HAIKU_TIER_BOUNDARY ? "strongLong" : "strong";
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
			return choiceForTier("strong", tokens);
		default:
			return choice; // strong/strongLong/frontier: stay put
	}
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
		route(request, ctx) {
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
				// A quota/overload error is an infrastructure problem, not a hard task.
				// Switch to a different cheap model and quota pool instead of paying up.
				if (OVERLOAD.test(error)) {
					return routeChoice(request, ctx, "fallback", { choice: "fallback", escalations: state?.escalations ?? 0 });
				}
				if (error && !CONTEXT_ERROR.test(error) && (state?.escalations ?? 0) < 1) {
					const current = state?.choice ?? choiceForTier(baseTier, tokens);
					const next = escalate(current, tokens);
					if (next !== current) {
						return routeChoice(request, ctx, next, { choice: next, escalations: (state?.escalations ?? 0) + 1 });
					}
				}
			}

			// A cheap model spinning on the same failing tool call is a capability
			// signal, even when the newest user message reads like a simple follow-up.
			if (stalled(request.messages) && (state?.escalations ?? 0) < 1) {
				const current = state?.choice ?? choiceForTier(baseTier, tokens);
				const next = escalate(current, tokens);
				if (next !== current) {
					return routeChoice(request, ctx, next, { choice: next, escalations: (state?.escalations ?? 0) + 1 });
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
		description: "Show opencode-go/auto tiers, costs and the last routing decision",
		handler: async (_args, ctx) => {
			const lines = [
				`${PROVIDER}/${VIRTUAL_ID}: low=fast flash, medium=default flash, high=strong, max=frontier`,
				...Object.entries(CHOICES).map(([id, choice]) => `  ${id.padEnd(11)} ${choice.modelId.padEnd(22)} ${choice.price.padEnd(15)} ${choice.why}`),
				`Last: ${lastDecision}`,
			];
			ctx.ui.notify(lines.join("\n"), "info");
		},
	});
}
