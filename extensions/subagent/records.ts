import { CODEMODE_SCRIPT_MAX_CHARS } from "./config.ts";
import { formatByteSize, sanitize, sliceWholeChars, truncateArgString } from "./text.ts";
import type { SubagentDetails, ToolCallRecord } from "./types.ts";

export function formatCodemodeSummary(code: string): string {
	const clean = code
		.split("\n")
		.map((l) => sanitize(l).trim())
		.filter((l) => l && l !== "return")
		// sanitize() already replaced tabs with spaces; collapse runs for a clean one-liner.
		.map((l) => l.replace(/ {2,}/g, " "));
	if (clean.length === 0) return "codemode: script";
	const first = clean[0];
	return `codemode: ${clean.length > 1 ? `${first} …` : first}`;
}

export function formatToolCall(name: string, args: Record<string, unknown> | undefined): string {
	// Keep full detail here; width layout happens at render time to fit the terminal.
	const oneLine = (s: string) => sanitize(s.replace(/\s+/g, " ")).trim();
	if (name === "bash" && typeof args?.command === "string") return `$ ${oneLine(args.command)}`;
	if (name === "read" && typeof args?.path === "string") return `read ${oneLine(args.path)}`;
	if ((name === "edit" || name === "write") && typeof args?.path === "string") return `${name} ${oneLine(args.path)}`;
	if (name === "grep" && typeof args?.pattern === "string") return `grep /${oneLine(args.pattern)}/`;
	if (name === "find" && typeof args?.pattern === "string") return `find ${oneLine(args.pattern)}`;
	if (name === "ls") return `ls ${oneLine(typeof args?.path === "string" ? args.path : ".")}`;
	if (name === "codemode" && typeof args?.code === "string") return formatCodemodeSummary(args.code);
	try {
		const rest = args ? oneLine(JSON.stringify(args)) : "";
		return rest && rest !== "{}" ? `${name} ${rest}` : name;
	} catch {
		return name;
	}
}

// Render-time normalization so older persisted sessions (stored before formatting
// changes) also display cleanly.
export function normalizeToolLine(line: string): string {
	if (typeof line !== "string") return "";
	if (!line.startsWith("codemode {")) return line;
	try {
		const parsed = JSON.parse(line.slice("codemode ".length));
		if (parsed && typeof parsed.code === "string") return formatCodemodeSummary(parsed.code);
	} catch {
		/* string may have been length-clipped before JSON completion */
	}
	const m = line.slice("codemode ".length).match(/^\{"code":"((?:[^"\\]|\\.)*)/);
	if (m) {
		let escaped = m[1].replace(/[….]+$/g, "");
		if (escaped.endsWith("\\") && !escaped.endsWith("\\\\")) escaped = escaped.slice(0, -1);
		try {
			return formatCodemodeSummary(JSON.parse(`"${escaped}"`));
		} catch {
			/* fall through */
		}
	}
	return line;
}

export function compactArgValue(key: string, value: unknown): unknown {
	if (value === null || typeof value === "number" || typeof value === "boolean") return value;
	if (typeof value === "string") {
		if (/base64|image|payload/i.test(key) && value.length > 1024) return "[image payload]";
		return truncateArgString(value, 2_048);
	}
	try {
		const json = JSON.stringify(value);
		if (json.length <= 4_096) return JSON.parse(json);
		return truncateArgString(json, 2_048);
	} catch {
		return String(value);
	}
}

export function compactRawArgs(
	name: string,
	args: Record<string, unknown> | undefined,
): Record<string, unknown> | undefined {
	if (!args || typeof args !== "object") return undefined;
	const pick = (keys: string[], special?: Record<string, number>) => {
		const out: Record<string, unknown> = {};
		for (const k of keys) {
			if (args[k] === undefined) continue;
			out[k] = special?.[k] !== undefined ? truncateArgString(String(args[k]), special[k]) : compactArgValue(k, args[k]);
		}
		return out;
	};
	switch (name) {
		case "bash":
			return pick(["command", "timeout"], { command: 20_000 });
		case "read":
			return pick(["path", "offset", "limit"]);
		case "grep":
			return pick(["pattern", "path", "glob", "limit", "ignoreCase", "literal", "context"]);
		case "find":
			return pick(["pattern", "path", "limit"]);
		case "ls":
			return pick(["path", "limit"]);
		case "edit":
			return pick(["path"]);
		case "write":
			return pick(["path"]);
		case "codemode":
			return pick(["code"], { code: 2_048 });
		default: {
			const out: Record<string, unknown> = {};
			for (const [k, v] of Object.entries(args)) out[k] = compactArgValue(k, v);
			return out;
		}
	}
}

export function buildToolRecord(
	id: string,
	name: string,
	args: Record<string, unknown> | undefined,
): ToolCallRecord {
	const safeArgs = args && typeof args === "object" ? args : undefined;
	const toolName = String(name || "tool");
	const record: ToolCallRecord = {
		id: String(id),
		name: toolName,
		summary: formatToolCall(toolName, safeArgs),
		status: "running",
	};
	const rawArgs = compactRawArgs(toolName, safeArgs);
	if (rawArgs && Object.keys(rawArgs).length > 0) record.rawArgs = rawArgs;
	if (toolName === "codemode" && typeof safeArgs?.code === "string") {
		const cleanCode = sanitize(safeArgs.code);
		record.script = cleanCode.length > CODEMODE_SCRIPT_MAX_CHARS ? sliceWholeChars(cleanCode, CODEMODE_SCRIPT_MAX_CHARS) : cleanCode;
		if (cleanCode.length > CODEMODE_SCRIPT_MAX_CHARS) {
			record.scriptTruncatedBytes = Math.max(
				0,
				Buffer.byteLength(cleanCode, "utf8") - Buffer.byteLength(record.script, "utf8"),
			);
		}
	}
	if (toolName === "edit" && Array.isArray(safeArgs?.edits)) {
		record.detailNote = `${safeArgs.edits.length} edit${safeArgs.edits.length === 1 ? "" : "s"}`;
	} else if (toolName === "write" && typeof safeArgs?.content === "string") {
		record.detailNote = formatByteSize(Buffer.byteLength(safeArgs.content, "utf8"));
	}
	return record;
}

function inferLegacyVerb(summary: string): string {
	if (summary.startsWith("$ ")) return "bash";
	if (summary.startsWith("codemode:")) return "codemode";
	const m = summary.match(/^([A-Za-z0-9_.:-]+)\b/);
	return m?.[1] ?? "tool";
}

export function getToolRecords(d: SubagentDetails | null | undefined): ToolCallRecord[] {
	if (!d || typeof d !== "object") return [];
	if (Array.isArray(d.toolCalls)) {
		return d.toolCalls.filter(
			(r): r is ToolCallRecord =>
				!!r && typeof r === "object" && typeof r.name === "string" && typeof r.summary === "string",
		);
	}
	if (Array.isArray(d.toolLog)) {
		const out: ToolCallRecord[] = [];
		d.toolLog.forEach((raw, i) => {
			if (typeof raw !== "string" || !raw.trim()) return;
			const summary = normalizeToolLine(sanitize(raw));
			if (!summary.trim()) return;
			out.push({ id: `legacy-${i}`, name: inferLegacyVerb(summary), summary, status: "done" });
		});
		return out;
	}
	return [];
}

export function getInnerCalls(r: ToolCallRecord): ToolCallRecord[] {
	return Array.isArray(r.innerCalls) ? r.innerCalls.filter((c) => c && typeof c === "object" && typeof c.summary === "string") : [];
}

export function isModelPseudoCall(r: ToolCallRecord): boolean {
	return typeof r.name === "string" && r.name.startsWith("models.");
}

export function innerRealToolCount(r: ToolCallRecord): number {
	if (typeof r.innerToolCount === "number") return r.innerToolCount;
	return getInnerCalls(r).filter((c) => !isModelPseudoCall(c)).length;
}

// Tool count = top-level non-codemode tool executions + real codemode inner tool executions
// (codemode wrappers are not double-counted; models.* model invocations are listed in the tree
// but excluded from the tool-call total).
export function formatUsage(d: SubagentDetails): string {
	const records = getToolRecords(d);
	const computedInner = records.reduce((sum, r) => sum + innerRealToolCount(r), 0);
	let toolPart: string;
	if (Array.isArray(d.toolCalls)) {
		const innerTotal =
			(d.omittedToolCalls ?? 0) > 0 && typeof d.toolInnerCount === "number" ? d.toolInnerCount : computedInner;
		const computed = records.filter((r) => r.name !== "codemode").length + computedInner;
		const total = (d.omittedToolCalls ?? 0) > 0 && typeof d.toolCount === "number" ? d.toolCount : computed;
		toolPart = `${total} tool call${total === 1 ? "" : "s"}${innerTotal > 0 ? ` (${innerTotal} via codemode)` : ""}`;
	} else {
		const legacyCount = typeof d.toolCount === "number" ? d.toolCount : records.length;
		toolPart = `${legacyCount} tool call${legacyCount === 1 ? "" : "s"}`;
	}
	const turns = Number(d.turns) || 0;
	const parts = [
		`${turns} turn${turns === 1 ? "" : "s"}`,
		toolPart,
		`↑${Number(d.input) || 0} ↓${Number(d.output) || 0}`,
	];
	const cacheRead = Number(d.cacheRead);
	const cacheWrite = Number(d.cacheWrite);
	if (typeof d.cost === "number" && Number.isFinite(d.cost) && d.cost > 0) parts.push(`$${d.cost.toFixed(4)}`);
	if (Number.isFinite(cacheRead) && cacheRead > 0) parts.push(`R${cacheRead}`);
	if (Number.isFinite(cacheWrite) && cacheWrite > 0) parts.push(`W${cacheWrite}`);
	if (typeof d.durationMs === "number" && Number.isFinite(d.durationMs) && d.durationMs > 0) {
		parts.push(`${(d.durationMs / 1000).toFixed(1)}s`);
	}
	return parts.join(" · ");
}

export function stringifyInlineArg(value: unknown): string {
	if (typeof value === "string") return truncateArgString(value, 2_048).replace(/\s+/g, " ").trim();
	try {
		return sanitize(JSON.stringify(value) ?? String(value)).replace(/\s+/g, " ").trim();
	} catch {
		return sanitize(String(value));
	}
}
