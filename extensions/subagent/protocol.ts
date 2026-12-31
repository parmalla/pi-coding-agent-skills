import { STDERR_BUFFER_CHARS } from "./config.ts";
import { textOf } from "./text.ts";
import { ToolTracker } from "./tracker.ts";
import type { RunStatus, SubagentDetails, ToolUsage } from "./types.ts";

export type EmitHint = "none" | "throttled" | "immediate";

function appendTail(current: string, next: string, maxChars: number): string {
	const combined = current + next;
	let start = Math.max(0, combined.length - maxChars);
	const code = combined.charCodeAt(start);
	if (start > 0 && code >= 0xdc00 && code <= 0xdfff) start++;
	return combined.slice(start);
}

/**
 * Per-run child JSONL protocol reducer. Owns usage, assistant outcome text, stderr
 * tail and the ToolTracker; never touches timers, processes or onUpdate.
 */
export class ProtocolReducer {
	readonly tracker: ToolTracker;
	readonly usage: ToolUsage = {
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: 0,
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
	};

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
		if (event.type !== "message_end" || !event.message) return "none";

		const m = event.message;
		if (m.role === "assistant") {
			this.details.turns++;
			if (m.usage && typeof m.usage === "object") this.addUsage(m.usage, true);
			if (m.provider && m.model) this.details.model = `${m.provider}/${m.model}`;
			// Final assistant message is authoritative: never substitute stale preamble
			// from an earlier turn when the final message has no text blocks.
			this.currentFinalText = textOf(m);
			this.currentLastError = typeof m.errorMessage === "string" ? m.errorMessage : "";
			this.currentStopReason = typeof m.stopReason === "string" ? m.stopReason : "";
			return "immediate";
		}
		if (m.role === "toolResult" && m.usage && typeof m.usage === "object") {
			// Nested model work (e.g. codemode models.*) is reported on tool results and is
			// separate from assistant main-model usage.
			this.addUsage(m.usage, false);
			return "throttled";
		}
		return "none";
	}

	snapshotTools(finalStatus?: RunStatus): void {
		this.tracker.snapshot(finalStatus);
	}

	private addUsage(u: Record<string, any>, updateContextTokens: boolean): void {
		const cost = u.cost ?? {};
		this.details.input += u.input ?? 0;
		this.details.output += u.output ?? 0;
		this.details.cost += cost.total ?? 0;
		if (updateContextTokens && typeof u.totalTokens === "number") this.details.contextTokens = u.totalTokens;
		this.usage.input += u.input ?? 0;
		this.usage.output += u.output ?? 0;
		this.usage.cacheRead += u.cacheRead ?? 0;
		this.usage.cacheWrite += u.cacheWrite ?? 0;
		this.usage.totalTokens += u.totalTokens ?? 0;
		this.usage.cost.input += cost.input ?? 0;
		this.usage.cost.output += cost.output ?? 0;
		this.usage.cost.cacheRead += cost.cacheRead ?? 0;
		this.usage.cost.cacheWrite += cost.cacheWrite ?? 0;
		this.usage.cost.total += cost.total ?? 0;
	}
}
