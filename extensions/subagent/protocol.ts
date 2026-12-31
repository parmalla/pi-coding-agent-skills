import { STDERR_BUFFER_CHARS } from "./config.ts";
import { textOf } from "./text.ts";
import { ToolTracker } from "./tracker.ts";
import type { SubagentDetails, SubagentUsageRecord, ToolUsage } from "./types.ts";

export type EmitHint = "none" | "throttled" | "immediate";

function numericValue(value: unknown): number | undefined {
	if (typeof value === "number") return Number.isFinite(value) ? value : undefined;
	if (typeof value === "string" && value.trim() !== "") {
		const n = Number(value);
		return Number.isFinite(n) ? n : undefined;
	}
	return undefined;
}

function num(value: unknown): number {
	return numericValue(value) ?? 0;
}

function definedNum(value: unknown): number | undefined {
	return numericValue(value);
}

function emptyUsage(): ToolUsage {
	return {
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 0,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};
}

/** Copy pi's Usage shape defensively: finite numbers, full cost object, optional detail fields preserved. */
export function normalizeToolUsage(u: Record<string, any>): ToolUsage {
	const cost = u && typeof u.cost === "object" && u.cost ? u.cost : {};
	const out = emptyUsage();
	out.input = num(u?.input);
	out.output = num(u?.output);
	out.cacheRead = num(u?.cacheRead);
	out.cacheWrite = num(u?.cacheWrite);
	out.totalTokens = num(u?.totalTokens);
	out.cost = {
		input: num(cost.input),
		output: num(cost.output),
		cacheRead: num(cost.cacheRead),
		cacheWrite: num(cost.cacheWrite),
		total: num(cost.total),
	};
	if (definedNum(u?.cacheWrite1h) !== undefined) out.cacheWrite1h = u.cacheWrite1h;
	if (definedNum(u?.reasoning) !== undefined) out.reasoning = u.reasoning;
	if (definedNum(u?.imageOutput) !== undefined) out.imageOutput = u.imageOutput;
	if (typeof cost.totalFromProvider === "boolean") out.cost.totalFromProvider = cost.totalFromProvider;
	return out;
}

/** Mirror pi's combineUsage() semantics over an array of normalized usage records. */
export function sumToolUsages(usages: readonly ToolUsage[]): ToolUsage {
	const out = emptyUsage();
	let totalFromProvider = true;
	for (const u of usages) {
		out.input += u.input;
		out.output += u.output;
		out.cacheRead += u.cacheRead;
		out.cacheWrite += u.cacheWrite;
		out.totalTokens += u.totalTokens;
		if (u.cacheWrite1h !== undefined || out.cacheWrite1h !== undefined) out.cacheWrite1h = (out.cacheWrite1h ?? 0) + (u.cacheWrite1h ?? 0);
		if (u.reasoning !== undefined || out.reasoning !== undefined) out.reasoning = (out.reasoning ?? 0) + (u.reasoning ?? 0);
		if (u.imageOutput !== undefined || out.imageOutput !== undefined) out.imageOutput = (out.imageOutput ?? 0) + (u.imageOutput ?? 0);
		out.cost.input += u.cost.input;
		out.cost.output += u.cost.output;
		out.cost.cacheRead += u.cost.cacheRead;
		out.cost.cacheWrite += u.cost.cacheWrite;
		out.cost.total += u.cost.total;
		if (u.cost.totalFromProvider !== true) totalFromProvider = false;
	}
	if (usages.length > 0) out.cost.totalFromProvider = totalFromProvider;
	return out;
}

export function hasUsageActivity(u: ToolUsage): boolean {
	return (
		u.input !== 0 ||
		u.output !== 0 ||
		u.cacheRead !== 0 ||
		u.cacheWrite !== 0 ||
		u.totalTokens !== 0 ||
		u.cost.total !== 0
	);
}

function appendTail(current: string, next: string, maxChars: number): string {
	const combined = current + next;
	let start = Math.max(0, combined.length - maxChars);
	const code = combined.charCodeAt(start);
	if (start > 0 && code >= 0xdc00 && code <= 0xdfff) start++;
	return combined.slice(start);
}

/**
 * Per-run child JSONL protocol reducer. Owns assistant model-attributed usage,
 * nested/compaction usage, assistant outcome text, stderr tail and ToolTracker;
 * never touches timers, processes or onUpdate.
 */
export class ProtocolReducer {
	readonly tracker: ToolTracker;
	/** Assistant message usage only, one entry per contributing assistant message. */
	readonly usageRecords: SubagentUsageRecord[] = [];

	private readonly nestedUsages: ToolUsage[] = [];
	private lastProvider = "";
	private lastModel = "";
	private currentFinalText = "";
	private currentLastError = "";
	private currentStopReason = "";
	private currentStderr = "";
	private settledAborted: boolean | undefined;

	constructor(private readonly details: SubagentDetails) {
		this.tracker = new ToolTracker(details);
	}

	get finalText(): string {
		return this.currentFinalText;
	}
	get lastError(): string {
		return this.currentLastError;
	}
	get lastStopReason(): string {
		return this.currentStopReason;
	}
	get stderr(): string {
		return this.currentStderr;
	}

	get childAborted(): boolean {
		// agent_settled is session-level authoritative when present; otherwise use the
		// final assistant message's stop reason.
		return this.settledAborted ?? this.currentStopReason === "aborted";
	}

	appendStderr(text: string): void {
		if (!text) return;
		this.currentStderr = appendTail(this.currentStderr, text, STDERR_BUFFER_CHARS);
	}

	handleLine(line: string): EmitHint {
		if (!line.trim()) return "none";
		let event: Record<string, any>;
		try {
			event = JSON.parse(line);
		} catch {
			return "none"; // non-JSON or malformed line
		}
		if (!event || typeof event !== "object") return "none";

		if (
			event.type === "tool_execution_start" ||
			event.type === "tool_execution_update" ||
			event.type === "tool_execution_end"
		) {
			this.tracker.handleEvent(event);
			return "throttled";
		}
		if (event.type === "agent_settled") {
			if (typeof event.aborted === "boolean") this.settledAborted = event.aborted;
			return "throttled";
		}
		if (event.type === "compaction_end") {
			const usage = event.result?.usage;
			if (usage && typeof usage === "object") {
				this.recordNestedUsage(usage, false);
				return "throttled";
			}
			return "none";
		}
		if (event.type !== "message_end" || !event.message) return "none";

		const m = event.message;
		if (m.role === "assistant") {
			this.details.turns++;
			if (typeof m.provider === "string" && m.provider) {
				this.lastProvider = m.provider;
				if (typeof m.model === "string" && m.model) this.details.model = `${m.provider}/${m.model}`;
			}
			if (typeof m.responseModel === "string" && m.responseModel) this.lastModel = m.responseModel;
			else if (typeof m.model === "string" && m.model) this.lastModel = m.model;
			if (m.usage && typeof m.usage === "object") {
				this.addDetailsUsage(m.usage, true);
				this.recordAssistantUsage(m.provider, m.responseModel ?? m.model, m.usage);
			}
			// Final assistant message is authoritative: never substitute stale preamble
			// from an earlier turn when the final message has no text blocks.
			this.currentFinalText = textOf(m);
			this.currentLastError = typeof m.errorMessage === "string" ? m.errorMessage : "";
			this.currentStopReason = typeof m.stopReason === "string" ? m.stopReason : "";
			return "immediate";
		}
		if (m.role === "toolResult" && m.usage && typeof m.usage === "object") {
			// Nested model work can span many models and ToolResultMessage carries no model
			// identity. Keep it out of per-model assistant records (Option A).
			this.recordNestedUsage(m.usage, false);
			return "throttled";
		}
		return "none";
	}

	/** Assistant usage grouped by provider/model (breakdown output is identical to per-message rows). */
	assistantUsageBuckets(): SubagentUsageRecord[] {
		const groups = new Map<string, { provider: string; model: string; usages: ToolUsage[] }>();
		for (const record of this.usageRecords) {
			const key = `${record.provider}\u0000${record.model}`;
			let group = groups.get(key);
			if (!group) {
				group = { provider: record.provider, model: record.model, usages: [] };
				groups.set(key, group);
			}
			group.usages.push(record.usage);
		}
		return Array.from(groups.values(), (g) => ({
			provider: g.provider,
			model: g.model,
			usage: sumToolUsages(g.usages),
		}));
	}

	/** Tool-result + compaction usage returned on the parent tool result under pi's native "Tools/summaries" bucket. */
	nestedToolUsage(): ToolUsage | undefined {
		if (this.nestedUsages.length === 0) return undefined;
		const sum = sumToolUsages(this.nestedUsages);
		return hasUsageActivity(sum) ? sum : undefined;
	}

	private recordAssistantUsage(provider: unknown, model: unknown, raw: Record<string, any>): void {
		const usage = normalizeToolUsage(raw);
		if (!hasUsageActivity(usage)) return;
		const planModel = this.details.model ?? "";
		const fallback = planModel.split("/");
		const fallbackProvider = fallback.length > 1 ? fallback[0] : "";
		const fallbackModel = (fallback.length > 1 ? fallback.slice(1).join("/") : fallback[0]).split(":")[0];
		const recordProvider =
			(typeof provider === "string" && provider) || this.lastProvider || fallbackProvider || "unknown";
		const recordModel =
			(typeof model === "string" && model) || this.lastModel || fallbackModel || "unknown";
		this.usageRecords.push({ provider: recordProvider, model: recordModel, usage });
	}

	private recordNestedUsage(raw: Record<string, any>, updateContextTokens: boolean): void {
		this.addDetailsUsage(raw, updateContextTokens);
		const usage = normalizeToolUsage(raw);
		if (hasUsageActivity(usage)) this.nestedUsages.push(usage);
	}

	private addDetailsUsage(raw: Record<string, any>, updateContextTokens: boolean): void {
		const u = normalizeToolUsage(raw);
		this.details.input += u.input;
		this.details.output += u.output;
		this.details.cacheRead = (this.details.cacheRead ?? 0) + u.cacheRead;
		this.details.cacheWrite = (this.details.cacheWrite ?? 0) + u.cacheWrite;
		this.details.cost += u.cost.total;
		if (updateContextTokens && u.totalTokens > 0) this.details.contextTokens = u.totalTokens;
	}
}
