export type RunStatus = "running" | "completed" | "failed" | "aborted";
export type ToolCallStatus = "running" | "done" | "error" | "cancelled";

export interface ToolCallRecord {
	id: string;
	name: string;
	summary: string;
	rawArgs?: Record<string, unknown>;
	script?: string;
	scriptTruncatedBytes?: number;
	detailNote?: string;
	status: ToolCallStatus;
	isError?: boolean;
	durationMs?: number;
	error?: string;
	innerCalls?: ToolCallRecord[];
	/** Total real inner tool executions (excludes models.* pseudo-calls), even if innerCalls is storage-capped. */
	innerToolCount?: number;
	/** Inner rows omitted from stored innerCalls by the per-codemode storage cap. */
	omittedInnerCalls?: number;
}

export interface SubagentDetails {
	status: RunStatus;
	model?: string;
	thinking?: string;
	cwd?: string;
	toolsOverride?: string[];
	toolCalls?: ToolCallRecord[];
	toolCount?: number;
	toolInnerCount?: number;
	omittedToolCalls?: number;
	reportText?: string;
	reportTruncated?: boolean;
	stderrTail?: string;
	exitCode?: number | null;
	signal?: string | null;
	stopReason?: string;
	fullReportPath?: string;
	turns: number;
	input: number;
	output: number;
	cacheRead?: number;
	cacheWrite?: number;
	cost: number;
	contextTokens: number;
	durationMs: number;
	error?: string;
	isError?: boolean;
	/** @deprecated legacy persisted sessions only */
	toolLog?: string[];
}

export interface ToolUsage {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	cacheWrite1h?: number;
	reasoning?: number;
	imageOutput?: number;
	totalTokens: number;
	cost: {
		input: number;
		output: number;
		cacheRead: number;
		cacheWrite: number;
		total: number;
		totalFromProvider?: boolean;
	};
}

/** Model-attributed usage recorded to the parent session via pi.appendUsage(). */
export interface SubagentUsageRecord {
	provider: string;
	model: string;
	usage: ToolUsage;
}

export interface SubagentInput {
	task: string;
	tools?: string[];
	model?: string;
	thinking?: string;
	cwd?: string;
	systemPrompt?: string;
}

export interface RunPlan {
	cwd: string;
	model: string;
	thinking?: string;
	tools: string[];
	excludeTools: string;
	args: string[];
}

export interface ProcessOutcome {
	code: number | null;
	signal: string | null;
	spawnError?: Error;
}
