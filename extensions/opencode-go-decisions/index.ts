/**
 * opencode-go-decisions — OpenCode Go's decision models for codemode's `models.classify()`.
 *
 * Registers three decision models (type "classifier") that pi 1.7.0 does not ship:
 *
 *   jev-1.14             System One   text only        (docs: no image input)
 *   gemini-decision-1    System One   text + image     (docs: images in state)
 *   gpt-6-luna-decision  OpenAI Decisions text + image (docs: images as input_image)
 *
 * They live under their own provider, `opencode-go-decisions`, because pi's
 * legacy `models` registration replaces every model of a provider (chat too),
 * and registering under `opencode-go` would drop the chat catalog and the
 * `opencode-go/auto` router. The key is still the `opencode-go` credential in
 * auth.json, read at request time by a `!jq` command, so there is one key.
 *
 * Wire formats were captured with curl against both endpoints before writing
 * this file (see README.md). Decision requests need no x-opencode-session header.
 */

import { homedir } from "node:os";
import { join } from "node:path";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const PROVIDER = "opencode-go-decisions";
const CREDENTIAL = "opencode-go";

const SYSTEMONE_BASE = "https://opencode.ai/inference/go/systemone/v1";
const DECISIONS_BASE = "https://opencode.ai/inference/go/openai/v1";

/** Pi's own built-in label for System One errors, so its image error text matches. */
const SYSTEMONE_LABEL = "System One API";
const DECISIONS_LABEL = "OpenAI Decisions";

const API_SYSTEMONE = "opencode-go-systemone";
const API_DECISIONS = "opencode-go-openai-decisions";

/** Image types both wire formats accept (docs and the Go model catalog agree on these). */
const IMAGE_TYPES = new Set(["image/png", "image/jpeg", "image/webp", "image/gif"]);
/** OpenAI Decisions accepts at most this many images per request (pi's limit too). */
const MAX_DECISION_IMAGES = 128;

/** Go catalog `limit.context` for each model; the docs price table has no context column. */
const CONTEXT = { jev: 64_000, gemini: 262_144, luna: 1_050_000 };

// ---------------------------------------------------------------------------
// Local mirrors of pi's classifier types (structural; pi does the typing at runtime).
// ---------------------------------------------------------------------------

type Rates = { input: number; output: number; cacheRead: number; cacheWrite: number };
type Tier = Rates & { inputTokensAbove: number };

interface ClassifierModel {
	provider: string;
	id: string;
	api: string;
	baseUrl: string;
	input: ("text" | "image")[];
	cost: Rates & { tiers?: Tier[] };
}

interface ImageBlock {
	type: "image";
	data: string;
	mimeType: string;
}

type Question =
	| { type: "choice"; instructions: string; criteria: Record<string, string> }
	| { type: "score"; instructions: string; criteria: string[] }
	| { type: "bool"; instructions: string; criteria: { true: string; false: string } };

interface ClassifierContext {
	state: Record<string, unknown>;
	images?: ImageBlock[];
	questions: Record<string, Question>;
}

interface ClassifyOptions {
	apiKey?: string;
	signal?: AbortSignal;
	timeoutMs?: number;
	headers?: Record<string, string>;
	fetch?: typeof fetch;
}

type Answer =
	| { type: "choice"; choice: string; probabilities: Record<string, number>; confidence: number }
	| { type: "score"; score: number; confidence: number }
	| { type: "bool"; probability: number };

interface Usage {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	totalTokens: number;
	cost: { input: number; output: number; cacheRead: number; cacheWrite: number; total: number };
}

interface ClassifierResult {
	api: string;
	provider: string;
	model: string;
	answers: Record<string, Answer>;
	usage?: Usage;
	stopReason: "stop" | "error" | "aborted";
	errorMessage?: string;
	timestamp: number;
}

// ---------------------------------------------------------------------------
// Shared helpers
// ---------------------------------------------------------------------------

type Json = Record<string, unknown>;

function isRecord(value: unknown): value is Json {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function requiredNumber(value: unknown, field: string): number {
	if (typeof value !== "number" || !Number.isFinite(value)) throw new Error(`returned an invalid ${field}`);
	return value;
}

/** Token counts: non-negative finite numbers, missing counts are zero. */
function tokenCount(value: unknown): number {
	return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : 0;
}

/** Same tier rule as pi's calculateCost: the highest tier the input exceeds wins. */
function priceUsage(model: ClassifierModel, input: number, output: number, cacheRead: number, cacheWrite: number): Usage {
	const inputTokens = input + cacheRead + cacheWrite;
	let rates: Rates = model.cost;
	let matched = -1;
	for (const tier of model.cost.tiers ?? []) {
		if (inputTokens > tier.inputTokensAbove && tier.inputTokensAbove > matched) {
			rates = tier;
			matched = tier.inputTokensAbove;
		}
	}
	const cost = {
		input: (rates.input * input) / 1e6,
		output: (rates.output * output) / 1e6,
		cacheRead: (rates.cacheRead * cacheRead) / 1e6,
		cacheWrite: (rates.cacheWrite * cacheWrite) / 1e6,
		total: 0,
	};
	cost.total = cost.input + cost.output + cost.cacheRead + cost.cacheWrite;
	return { input, output, cacheRead, cacheWrite, totalTokens: inputTokens + output, cost };
}

/** POST JSON with the Go key. Non-2xx responses throw with the service's own message. */
async function postJson(label: string, url: string, body: unknown, options: ClassifyOptions): Promise<unknown> {
	if (!options.apiKey) throw new Error(`No API key for provider: ${PROVIDER}`);
	const timeout = options.timeoutMs !== undefined ? AbortSignal.timeout(options.timeoutMs) : undefined;
	const signal = options.signal && timeout ? AbortSignal.any([options.signal, timeout]) : (options.signal ?? timeout);
	const requestFetch = options.fetch ?? globalThis.fetch;
	const response = await requestFetch(url, {
		method: "POST",
		headers: {
			"content-type": "application/json",
			authorization: `Bearer ${options.apiKey}`,
			"user-agent": "pi-opencode-go-decisions/1.0",
			...options.headers,
		},
		body: JSON.stringify(body),
		signal,
	});
	const text = await response.text();
	let parsed: unknown;
	try {
		parsed = text ? JSON.parse(text) : undefined;
	} catch {
		parsed = undefined;
	}
	if (!response.ok) {
		const detail = isRecord(parsed) && isRecord(parsed.error) ? parsed.error.message : isRecord(parsed) && isRecord(parsed.detail) ? parsed.detail.message : undefined;
		throw new Error(`${label} returned ${response.status}${typeof detail === "string" ? `: ${detail}` : ""}`);
	}
	if (!isRecord(parsed)) throw new Error(`${label} returned an unexpected response`);
	return parsed;
}

/** Shared envelope: every failure becomes a result with stopReason, never a throw. */
async function classifyWith(
	label: string,
	model: ClassifierModel,
	options: ClassifyOptions | undefined,
	run: (opts: ClassifyOptions) => Promise<Omit<ClassifierResult, "api" | "provider" | "model" | "stopReason" | "timestamp">>,
): Promise<ClassifierResult> {
	const base = { api: model.api, provider: model.provider, model: model.id, timestamp: Date.now() };
	try {
		const done = await run(options ?? {});
		return { ...base, ...done, stopReason: "stop" };
	} catch (error) {
		const message = error instanceof Error ? error.message : String(error);
		return {
			...base,
			answers: {},
			stopReason: options?.signal?.aborted ? "aborted" : "error",
			errorMessage: message.startsWith(label) ? message : `${label} error: ${message}`,
		};
	}
}

function checkImages(label: string, model: ClassifierModel, images: ImageBlock[] | undefined): ImageBlock[] {
	if (!images?.length) return [];
	if (!model.input.includes("image")) throw new Error(`${label} does not support image input for ${model.id}`);
	for (const image of images) {
		if (!IMAGE_TYPES.has(image.mimeType)) {
			throw new Error(`${label} accepts PNG, JPEG, WebP, and GIF images for ${model.id}, got ${image.mimeType}`);
		}
	}
	return images;
}

// ---------------------------------------------------------------------------
// System One: POST {base}/systemone  (jev-1.14, gemini-decision-1)
// ---------------------------------------------------------------------------

/**
 * Captured shapes (curl, Go key):
 *   request:  { model, state, questions }  noul = bool, choice/score as in pi's docs.
 *             Images go in `state` as image_url parts placed before the state object.
 *   response: { answers: { <id>: {type:"noul", noul:p} | {type:"choice", choice, probabilities:{v:p}, confidence}
 *                                           | {type:"score", score, confidence} },
 *               usage: { input_tokens, output_tokens } }
 *   errors:   { error: { type, message } } with HTTP 400/401.
 */
function systemOneAnswers(body: Json, context: ClassifierContext): Record<string, Answer> {
	const raw = body.answers;
	if (!isRecord(raw)) throw new Error("returned an unexpected response");
	const answers: Record<string, Answer> = {};
	for (const [id, question] of Object.entries(context.questions)) {
		const answer = raw[id];
		if (!isRecord(answer)) throw new Error(`did not return an answer for ${id}`);
		if (question.type === "bool") {
			if (answer.type !== "noul") throw new Error(`did not return a bool answer for ${id}`);
			answers[id] = { type: "bool", probability: requiredNumber(answer.noul, `probability for ${id}`) };
		} else if (question.type === "choice") {
			if (answer.type !== "choice" || typeof answer.choice !== "string") throw new Error(`did not return a choice answer for ${id}`);
			if (!isRecord(answer.probabilities)) throw new Error(`returned invalid probabilities for ${id}`);
			const probabilities = Object.fromEntries(
				Object.entries(answer.probabilities).map(([value, p]) => [value, requiredNumber(p, `probability for ${id}.${value}`)]),
			);
			answers[id] = {
				type: "choice",
				choice: answer.choice,
				probabilities,
				confidence: requiredNumber(answer.confidence, `confidence for ${id}`),
			};
		} else {
			if (answer.type !== "score") throw new Error(`did not return a score answer for ${id}`);
			answers[id] = {
				type: "score",
				score: requiredNumber(answer.score, `score for ${id}`),
				confidence: requiredNumber(answer.confidence, `confidence for ${id}`),
			};
		}
	}
	return answers;
}

async function classifySystemOne(model: ClassifierModel, context: ClassifierContext, options?: ClassifyOptions): Promise<ClassifierResult> {
	return classifyWith(SYSTEMONE_LABEL, model, options, async (opts) => {
		const images = checkImages(SYSTEMONE_LABEL, model, context.images);
		// Same wire shape pi uses for OpenRouter-style System One: image_url parts before the state.
		const state = images.length
			? [...images.map((image) => ({ type: "image_url", image_url: { url: `data:${image.mimeType};base64,${image.data}` } })), context.state]
			: context.state;
		const questions = Object.fromEntries(
			Object.entries(context.questions).map(([id, q]) => [id, q.type === "bool" ? { ...q, type: "noul" } : q]),
		);
		const body = await postJson(SYSTEMONE_LABEL, `${model.baseUrl.replace(/\/+$/u, "")}/systemone`, { model: model.id, state, questions }, opts);
		const usage = isRecord(body.usage) ? body.usage : undefined;
		const input = tokenCount(usage?.input_tokens);
		const output = tokenCount(usage?.output_tokens);
		return {
			answers: systemOneAnswers(body, context),
			usage: usage ? priceUsage(model, input, output, 0, 0) : undefined,
		};
	});
}

// ---------------------------------------------------------------------------
// OpenAI Decisions: POST {base}/decisions  (gpt-6-luna-decision)
// ---------------------------------------------------------------------------

/**
 * Captured shapes (curl, Go key):
 *   request:  { model, input, questions[] }
 *             input: JSON string, or [{role:"user", content:[input_text, input_image...]}] with images.
 *             questions: {type:"choice", name, instructions, choices:[{value, description}]}
 *                      | {type:"score", name, instructions, levels:[{label}]}
 *                      | {type:"predicate", name, instructions}   (no `criteria` key: 400)
 *   response: { answers: [ {type:"choice", name, choice, probabilities:[{value, probability}], confidence}
 *                        | {type:"score", name, score, probabilities, confidence}
 *                        | {type:"predicate", name, probability} ],
 *               usage: { input_tokens, input_tokens_details:{cached_tokens, cache_write_tokens}, output_tokens } }
 */
function predicateInstructions(question: Extract<Question, { type: "bool" }>): string {
	const meanings = [
		question.criteria.true ? `True means: ${question.criteria.true}` : "",
		question.criteria.false ? `False means: ${question.criteria.false}` : "",
	].filter(Boolean);
	return meanings.length > 0 ? `${question.instructions}\n${meanings.join("\n")}` : question.instructions;
}

function decisionQuestion(id: string, question: Question): Json {
	if (question.type === "choice") {
		return {
			type: "choice",
			name: id,
			instructions: question.instructions,
			choices: Object.entries(question.criteria).map(([value, description]) => (description ? { value, description } : { value })),
		};
	}
	if (question.type === "score") {
		return { type: "score", name: id, instructions: question.instructions, levels: question.criteria.map((label) => ({ label })) };
	}
	return { type: "predicate", name: id, instructions: predicateInstructions(question) };
}

function decisionAnswers(body: Json, context: ClassifierContext): Record<string, Answer> {
	if (!Array.isArray(body.answers)) throw new Error("returned an unexpected response");
	const byName = new Map<string, Json>();
	for (const entry of body.answers) if (isRecord(entry) && typeof entry.name === "string") byName.set(entry.name, entry);
	const answers: Record<string, Answer> = {};
	for (const [id, question] of Object.entries(context.questions)) {
		const answer = byName.get(id);
		if (!answer) throw new Error(`did not return an answer for ${id}`);
		if (answer.type === "refusal") throw new Error(`refused to answer ${id}`);
		if (question.type === "choice") {
			if (answer.type !== "choice" || typeof answer.choice !== "string") throw new Error(`did not return a choice answer for ${id}`);
			if (!Array.isArray(answer.probabilities)) throw new Error(`returned invalid probabilities for ${id}`);
			const probabilities = Object.fromEntries(
				answer.probabilities.map((entry: unknown) => {
					if (!isRecord(entry) || typeof entry.value !== "string") throw new Error(`returned invalid probabilities for ${id}`);
					return [entry.value, requiredNumber(entry.probability, `probability for ${id}.${entry.value}`)];
				}),
			);
			answers[id] = {
				type: "choice",
				choice: answer.choice,
				probabilities,
				confidence: requiredNumber(answer.confidence, `confidence for ${id}`),
			};
		} else if (question.type === "score") {
			if (answer.type !== "score") throw new Error(`did not return a score answer for ${id}`);
			answers[id] = {
				type: "score",
				score: requiredNumber(answer.score, `score for ${id}`),
				confidence: requiredNumber(answer.confidence, `confidence for ${id}`),
			};
		} else {
			if (answer.type !== "predicate") throw new Error(`did not return a predicate answer for ${id}`);
			answers[id] = { type: "bool", probability: requiredNumber(answer.probability, `probability for ${id}`) };
		}
	}
	return answers;
}

function decisionUsage(model: ClassifierModel, raw: unknown): Usage | undefined {
	if (!isRecord(raw)) return undefined;
	const total = tokenCount(raw.input_tokens);
	const output = tokenCount(raw.output_tokens);
	const details = isRecord(raw.input_tokens_details) ? raw.input_tokens_details : {};
	const cacheRead = Math.min(tokenCount(details.cached_tokens), total);
	const cacheWrite = Math.min(tokenCount(details.cache_write_tokens), total - cacheRead);
	return priceUsage(model, total - cacheRead - cacheWrite, output, cacheRead, cacheWrite);
}

async function classifyDecisions(model: ClassifierModel, context: ClassifierContext, options?: ClassifyOptions): Promise<ClassifierResult> {
	return classifyWith(DECISIONS_LABEL, model, options, async (opts) => {
		const images = checkImages(DECISIONS_LABEL, model, context.images);
		if (images.length > MAX_DECISION_IMAGES) {
			throw new Error(`${DECISIONS_LABEL} accepts at most ${MAX_DECISION_IMAGES} images for ${model.id}, got ${images.length}`);
		}
		const state = JSON.stringify(context.state);
		const input = images.length
			? [
					{
						role: "user",
						content: [
							{ type: "input_text", text: state },
							...images.map((image) => ({ type: "input_image", image_url: `data:${image.mimeType};base64,${image.data}` })),
						],
					},
				]
			: state;
		const questions = Object.entries(context.questions).map(([id, q]) => decisionQuestion(id, q));
		const body = await postJson(DECISIONS_LABEL, `${model.baseUrl.replace(/\/+$/u, "")}/decisions`, { model: model.id, input, questions }, opts);
		return { answers: decisionAnswers(body, context), usage: decisionUsage(model, body.usage) };
	});
}

// ---------------------------------------------------------------------------
// Registration
// ---------------------------------------------------------------------------

const JEV_COST: Rates = { input: 0.042, output: 0, cacheRead: 0, cacheWrite: 0 };
const GEMINI_COST: Rates = { input: 0.1, output: 0, cacheRead: 0, cacheWrite: 0 };
/** Docs: $0.10 in / $0.01 cached read / $0.125 cache write up to 272K; above 272K $0.20 / $0.02 / $0.25. */
const LUNA_COST = {
	input: 0.1,
	output: 0,
	cacheRead: 0.01,
	cacheWrite: 0.125,
	tiers: [{ inputTokensAbove: 272_000, input: 0.2, output: 0, cacheRead: 0.02, cacheWrite: 0.25 }],
};

export default function (pi: ExtensionAPI) {
	// The `!` command resolves at request time from the existing opencode-go credential.
	const authFile = join(process.env.PI_CODING_AGENT_DIR ?? join(homedir(), ".pi", "agent"), "auth.json");

	pi.registerProvider(PROVIDER, {
		name: "OpenCode Go Decisions",
		apiKey: `!jq -r '."${CREDENTIAL}".key' ${authFile}`,
		models: [
			{
				type: "classifier",
				id: "jev-1.14",
				name: "Jev 1.14",
				api: API_SYSTEMONE,
				baseUrl: SYSTEMONE_BASE,
				input: ["text"],
				cost: JEV_COST,
				contextWindow: CONTEXT.jev,
			},
			{
				type: "classifier",
				id: "gemini-decision-1",
				name: "Gemini Decision 1",
				api: API_SYSTEMONE,
				baseUrl: SYSTEMONE_BASE,
				input: ["text", "image"],
				cost: GEMINI_COST,
				contextWindow: CONTEXT.gemini,
			},
			{
				type: "classifier",
				id: "gpt-6-luna-decision",
				name: "GPT-6 Luna Decision",
				api: API_DECISIONS,
				baseUrl: DECISIONS_BASE,
				input: ["text", "image"],
				cost: LUNA_COST,
				contextWindow: CONTEXT.luna,
			},
		],
		classifiers: {
			[API_SYSTEMONE]: { classify: classifySystemOne },
			[API_DECISIONS]: { classify: classifyDecisions },
		},
	});
}
