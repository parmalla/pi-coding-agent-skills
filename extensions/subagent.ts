/**
 * Minimal one-shot subagent tool.
 *
 * Runs a single task in an isolated `pi --mode json -p --no-session` subprocess
 * and returns its final report. Blocking foreground only: no personas, chains,
 * background jobs, or process-global state.
 *
 * Parallel fan-out is native: emit multiple `subagent` calls in one assistant
 * turn (or call them concurrently from a `codemode` script).
 */

import { type ChildProcess, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, readdirSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { StringDecoder } from "node:string_decoder";
import { StringEnum } from "@earendil-works/pi-ai";
import {
	DEFAULT_MAX_BYTES,
	DEFAULT_MAX_LINES,
	type ExtensionAPI,
	getMarkdownTheme,
	truncateHead,
} from "@earendil-works/pi-coding-agent";
import { homedir, tmpdir } from "node:os";
import { Container, Markdown, Spacer, Text, truncateToWidth, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { Type } from "typebox";

// Default model for subagents, regardless of the parent session's model.
// Change this line (or pass `model` per call) to switch models.
const DEFAULT_MODEL = "opencode-go/deepseek-v4.1-flash";

type RunStatus = "running" | "completed" | "failed" | "aborted";
type ToolCallStatus = "running" | "done" | "error" | "cancelled";

interface ToolCallRecord {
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

interface SubagentDetails {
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
	cost: number;
	contextTokens: number;
	durationMs: number;
	error?: string;
	isError?: boolean;
	/** @deprecated legacy persisted sessions only */
	toolLog?: string[];
}

const CODEMODE_SCRIPT_MAX_CHARS = 20_000;
const STDERR_TAIL_CHARS = 4_096;
const MAX_STORED_TOP_LEVEL_CALLS = 500;
const MAX_STORED_INNER_PER_CODEMODE = 256;
const UPDATE_THROTTLE_MS = 200;

function hashString(s: string): number {
	let h = 0x811c9dc5;
	for (let i = 0; i < s.length; i++) {
		h ^= s.charCodeAt(i);
		h = Math.imul(h, 0x01000193);
	}
	return h >>> 0;
}

function sanitize(text: string): string {
	return String(text)
		.replace(/\r\n?/g, "\n")
		.replace(/\t/g, "  ")
		.replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, "")
		.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "")
		.replace(/\x1b[@-Z\\-_]/g, "")
		.replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, "");
}

const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;

const SubagentParams = Type.Object({
	task: Type.String({
		description:
			"Self-contained task prompt. The subagent shares no conversation history with you, so include all relevant context, file paths, constraints, and what it should report back.",
	}),
	tools: Type.Optional(
		Type.Array(Type.String(), {
			description:
				'Tool allowlist (e.g. ["read", "grep"] for read-only recon). Defaults to your active tools plus codemode and codemode-reachable tools.',
		}),
	),
	model: Type.Optional(
		Type.String({
			description: `Model for this one subagent run only ("provider/model-id" or a model id like "kimi-k3.2-flash"). Defaults to ${DEFAULT_MODEL}. Whenever the user names a model for a subagent task, pass it here.`,
		}),
	),
	thinking: Type.Optional(StringEnum(THINKING_LEVELS, { description: "Thinking level override." })),
	cwd: Type.Optional(Type.String({ description: "Working directory for the subagent. Defaults to session cwd." })),
	systemPrompt: Type.Optional(
		Type.String({ description: "Extra system-prompt instructions appended to pi's default coding prompt." }),
	),
});

function getPiInvocation(args: string[]): { command: string; args: string[] } {
	const currentScript = process.argv[1];
	const isBunVirtual =
		currentScript !== undefined &&
		(currentScript.startsWith("/$bunfs/root/") || /^[A-Za-z]:[\\/]~BUN[\\/]root[\\/]/.test(currentScript));
	if (currentScript && !isBunVirtual && existsSync(currentScript)) {
		return { command: process.execPath, args: [currentScript, ...args] };
	}
	const execName = path.basename(process.execPath).toLowerCase();
	if (!/^(node|bun)(\.exe)?$/.test(execName)) {
		return { command: process.execPath, args };
	}
	return { command: "pi", args };
}

function collectDescendants(rootPid: number): number[] {
	const all = new Map<number, number>(); // pid -> ppid
	try {
		for (const entry of readdirSync("/proc")) {
			if (!/^\d+$/.test(entry)) continue;
			try {
				const stat = readFileSync(`/proc/${entry}/stat`, "utf8");
				const ppid = Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1]);
				all.set(Number(entry), ppid);
			} catch {
				/* process exited mid-scan */
			}
		}
	} catch {
		return [rootPid];
	}
	// Snapshot before killing so PIDs stay known even after reparenting to init.
	const result: number[] = [];
	const stack = [rootPid];
	while (stack.length) {
		const pid = stack.pop()!;
		result.push(pid);
		for (const [candidate, ppid] of all) {
			if (ppid === pid) stack.push(candidate);
		}
	}
	return result;
}

function killTree(proc: ChildProcess): void {
	if (proc.pid === undefined) return;
	const pid = proc.pid;
	if (process.platform === "win32") {
		try {
			const tk = spawn("taskkill", ["/pid", String(pid), "/T", "/F"], { stdio: "ignore" });
			tk.on("error", () => {});
			tk.unref();
		} catch {
			/* ignore */
		}
		return;
	}
	// Pi's bash tool and MCP servers put children in separate process groups,
	// so kill the whole process tree rather than only the child's pgid.
	const pids = process.platform === "linux" ? collectDescendants(pid) : [];
	try {
		process.kill(-pid, "SIGTERM");
	} catch {
		try {
			process.kill(pid, "SIGTERM");
		} catch {
			/* already gone */
		}
	}
	for (const p of pids) {
		if (p !== pid) {
			try {
				process.kill(p, "SIGTERM");
			} catch {
				/* already gone */
			}
		}
	}
	// Detached watchdog escalates to SIGKILL even if this parent process exits immediately.
	const killArgs = process.platform === "linux" ? pids.join(" ") : `-${pid} ${pid}`;
	try {
		const watchdog = spawn("sh", ["-c", `sleep 3; kill -KILL ${killArgs} 2>/dev/null || true`], {
			detached: true,
			stdio: "ignore",
		});
		watchdog.on("error", () => {});
		watchdog.unref();
	} catch {
		/* ignore */
	}
}

function formatCodemodeSummary(code: string): string {
	const codeLines = code
		.split("\n")
		.map((l) => sanitize(l).trim())
		.filter((l) => l && l !== "return");
	// sanitize() already replaced tabs with spaces; collapse runs for a clean one-liner.
	const clean = codeLines.map((l) => l.replace(/ {2,}/g, " ")).filter((l) => l !== "return");
	if (clean.length === 0) return "codemode: script";
	const first = clean[0] ?? "script";
	return `codemode: ${clean.length > 1 ? `${first} …` : first}`;
}

function formatToolCall(name: string, args: Record<string, unknown> | undefined): string {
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
function normalizeToolLine(line: string): string {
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

const graphemeSegmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });

// Slice whole grapheme clusters by display width; `end` is a UTF-16 offset in `s`.
function graphemeSlice(s: string, maxCols: number): { text: string; end: number; fits: boolean } {
	if (maxCols <= 0) return { text: "", end: 0, fits: visibleWidth(s) === 0 };
	let cols = 0;
	let end = 0;
	for (const { segment, index } of graphemeSegmenter.segment(s)) {
		const w = visibleWidth(segment);
		if (cols + w > maxCols) return { text: s.slice(0, end), end, fits: false };
		cols += w;
		end = index + segment.length;
	}
	return { text: s, end: s.length, fits: true };
}

function sliceTailVisible(s: string, maxCols: number): string {
	const segs = Array.from(graphemeSegmenter.segment(s), (x) => x.segment);
	let cols = 0;
	let start = segs.length;
	for (let i = segs.length - 1; i >= 0; i--) {
		const w = visibleWidth(segs[i]);
		if (cols + w > maxCols) break;
		cols += w;
		start = i;
	}
	return segs.slice(start).join("");
}

function shortenHome(s: string): string {
	const home = homedir();
	if (!home) return s;
	const esc = home.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
	return s.replace(new RegExp(`(^|[\\s"'=(])${esc}(?=/)`, "g"), "$1~");
}

// Stage E: collapse deep path middles (works inside quotes and --flag= prefixes).
function collapseMiddlePaths(s: string, widthBudget: number): string {
	const maxTok = Math.min(34, widthBudget);
	return s.replace(/(?:~\/|\/)[\p{L}\p{N}_.-]+(?:\/[\p{L}\p{N}_.-]+){3,}/gu, (path) => {
		if (visibleWidth(path) <= maxTok) return path;
		const isHome = path.startsWith("~/");
		const parts = (isHome ? path.slice(2) : path.slice(1)).split("/");
		return `${isHome ? "~/" : "/"}…/${parts.slice(-2).join("/")}`;
	});
}

// Cut a plain single-line string to <= budget cols, preferring a space boundary
// that fills a reasonable fraction of the budget, never returning "" unless budget is 0.
function cutHeadClean(s: string, budget: number): { text: string; nextStart: number } {
	if (budget <= 0) return { text: "", nextStart: 0 };
	const g = graphemeSlice(s, budget);
	if (g.fits) return { text: g.text, nextStart: s.length };

	let sepIdx = -1;
	for (let i = g.text.length - 1; i >= 0; i--) {
		if (g.text[i] === " ") {
			sepIdx = i;
			break;
		}
	}
	if (sepIdx > 0 && visibleWidth(g.text.slice(0, sepIdx)) >= budget * 0.45) {
		let next = sepIdx;
		while (next < s.length && s[next] === " ") next++;
		return { text: s.slice(0, sepIdx), nextStart: next };
	}
	// Long unbroken token: slice at exact grapheme boundary so row budget is fully used.
	return { text: g.text, nextStart: g.end };
}

function cleanCutTail(s: string, budget: number): string {
	if (budget <= 0) return "";
	if (visibleWidth(s) <= budget) return s;
	let cut = sliceHardGrapheme(s, budget).replace(/[\\|;]+$/g, "").trimEnd();
	// Drop short unclosed trailing quotes (never drop the whole string).
	const quotes = (cut.match(/(?<!\\)"/g) ?? []).length;
	if (quotes % 2 === 1) {
		const qpos = cut.lastIndexOf('"');
		const sp = cut.lastIndexOf(" ", qpos);
		if (qpos >= 0 && cut.length - qpos <= 30) {
			const candidate = cut.slice(0, sp >= 0 ? sp : qpos).replace(/[\\|;\s]+$/g, "");
			if (visibleWidth(candidate) >= Math.max(3, budget * 0.3)) cut = candidate;
		}
	}
	return cut;
}

function sliceHardGrapheme(s: string, maxCols: number): string {
	return graphemeSlice(s, maxCols).text;
}

function tailFor(fullSource: string, remainder: string): string {
	// Shell pipeline stages separated by " | " (skip || and tiny fragments).
	const pipes = fullSource.split(/\s\|\s/);
	if (pipes.length > 1) {
		for (let i = pipes.length - 1; i >= 1; i--) {
			const stage = pipes[i].replace(/\|+/g, "").trim();
			if (stage && visibleWidth(stage) <= 24) return `| ${stage}`;
		}
	}
	// Trailing file path / basename (handles JSON "path":".../x.ts"} endings, skips bare domains).
	const unbracketed = fullSource.replace(/["')\]}]+$/g, "").trimEnd();
	const lastTok = (unbracketed.split(/\s+/).pop() ?? "").replace(/^["'(]+/, "").replace(/["')\]}]+$/g, "");
	const base = lastTok.split("/").pop() ?? "";
	const hasExt = /\.[A-Za-z]{1,5}$/.test(base);
	const isBareDomain = !lastTok.includes("/") && /\.(com|org|net|io|co|ai|edu|gov|dev)$/i.test(lastTok);
	if (hasExt && !isBareDomain) {
		return sliceTailVisible(base, 20);
	}
	// Fallback: last meaningful word of remainder so a splice never shows a bare " …".
	const lastWord = remainder.replace(/["')\]}]+$/g, "").trim().split(/\s+/).pop() ?? "";
	return lastWord && lastWord.length <= 20 ? lastWord : "";
}

interface ActivityRow {
	indent: string;
	head: string;
	spliced?: boolean;
	tail?: string;
}

// A + D + E funnel (exact column budgets, direct source offsets, no re-join artifacts):
//   E (adaptive): `~` always; collapse deep path middles only if line overflows.
//   A: up to 2 visual rows; row 1 budget = w, row 2 budget = w - 2 (hanging indent).
//   D: only if remainder exceeds row 2's budget, splice row 2 keeping a meaningful tail.
function formatActivityRows(entry: string, contentWidth: number): ActivityRow[] {
	const s = sanitize(String(entry)).replace(/\s+/g, " ").trim();
	if (!s) return [];
	const w = Math.max(1, contentWidth);
	if (w < 12) {
		return visibleWidth(s) <= w ? [{ indent: "", head: s }] : [{ indent: "", head: sliceHardGrapheme(s, Math.max(1, w - 2)) + "…" }];
	}

	const sHome = shortenHome(s);
	if (visibleWidth(sHome) <= w) return [{ indent: "", head: sHome }];

	const compacted = collapseMiddlePaths(sHome, w);
	if (visibleWidth(compacted) <= w) return [{ indent: "", head: compacted }];

	// Stage A (lossless): wrap at word boundaries using the tighter row-2 budget
	// (w - 2) so EVERY resulting row fits both row 1 and indented row 2.
	const tightW = Math.max(1, w - 2);
	const wrapped = wrapTextWithAnsi(compacted, tightW).map((l) => l.trimEnd());
	if (wrapped.length <= 2) {
		return wrapped.map((head, i) => ({ indent: i === 0 ? "" : "  ", head }));
	}

	// Overflows 2 rows -> Stage D. Compute row 1 with word preference at full row-1 budget,
	// and derive the exact remainder from the source string (never re-join with " ").
	const wFull = wrapTextWithAnsi(compacted, w).map((l) => l.trimEnd());
	let row1Text = wFull[0];
	let offset = row1Text.length;
	if (!compacted.startsWith(row1Text)) {
		const fallback = cutHeadClean(compacted, w);
		row1Text = fallback.text;
		offset = fallback.nextStart;
	} else {
		while (offset < compacted.length && compacted[offset] === " ") offset++;
	}
	const rest = compacted.slice(offset);
	const row1: ActivityRow = { indent: "", head: row1Text };
	const row2Budget = Math.max(1, w - 2); // exact: indent("  ") + head <= w
	if (visibleWidth(rest) <= row2Budget) {
		return [row1, { indent: "  ", head: rest }];
	}

	// Stage D: row 2 overflows — splice it while preserving a tail when budget allows.
	let tail = tailFor(compacted, rest);
	let markerW = 3; // " … " or " …" (see renderer)
	let avail = w - 2 - markerW - (tail ? visibleWidth(tail) : 0);
	if (tail && avail < 6) {
		tail = sliceTailVisible(tail, Math.max(4, Math.floor(w * 0.3)));
		avail = w - 2 - markerW - (tail ? visibleWidth(tail) : 0);
	}
	if (!tail || avail < 4) {
		tail = "";
		markerW = 2; // trailing " …" without trailing space
		avail = Math.max(1, w - 2 - markerW);
	}
	const head = cleanCutTail(rest, avail);
	// If nothing was actually omitted (e.g. backoff matched rest length), don't show an ellipsis.
	if (visibleWidth(head) >= visibleWidth(rest)) {
		return [row1, { indent: "  ", head: rest }];
	}
	const cleanTail = tail && !head.endsWith(tail) ? tail : "";
	return [row1, { indent: "  ", head, spliced: true, ...(cleanTail ? { tail: cleanTail } : {}) }];
}

function textOf(message: unknown): string {
	const content = (message as { content?: unknown })?.content;
	if (!Array.isArray(content)) return "";
	return content
		.filter((b): b is { type: string; text: string } => !!b && typeof b === "object" && b.type === "text")
		.map((b) => b.text)
		.join("\n")
		.trim();
}

function formatDurationMs(ms: number): string {
	if (ms > 0 && ms < 100) return "<0.1s";
	return `${(ms / 1000).toFixed(1)}s`;
}

function formatByteSize(bytes: number): string {
	if (bytes < 1024) return `${bytes} B`;
	return `${(bytes / 1024).toFixed(1)} KB`;
}

function sliceWholeChars(s: string, maxChars: number): string {
	if (s.length <= maxChars) return s;
	let end = maxChars;
	const code = s.charCodeAt(end - 1);
	if (code >= 0xd800 && code <= 0xdbff) end -= 1; // do not split a UTF-16 surrogate pair
	return s.slice(0, Math.max(0, end));
}

function truncateArgString(s: string, maxChars: number): string {
	const clean = sanitize(s);
	if (clean.length <= maxChars) return clean;
	const head = sliceWholeChars(clean, maxChars);
	return `${head}… [${Buffer.byteLength(clean, "utf8") - Buffer.byteLength(head, "utf8")} more bytes]`;
}

function compactArgValue(key: string, value: unknown): unknown {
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

function compactRawArgs(name: string, args: Record<string, unknown> | undefined): Record<string, unknown> | undefined {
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

function buildToolRecord(id: string, name: string, args: Record<string, unknown> | undefined): ToolCallRecord {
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

function cloneToolRecord(r: ToolCallRecord): ToolCallRecord {
	const copy: ToolCallRecord = { ...r };
	if (r.rawArgs) copy.rawArgs = { ...r.rawArgs };
	if (r.innerCalls) copy.innerCalls = r.innerCalls.map(cloneToolRecord);
	return copy;
}

function inferLegacyVerb(summary: string): string {
	if (summary.startsWith("$ ")) return "bash";
	if (summary.startsWith("codemode:")) return "codemode";
	const m = summary.match(/^([A-Za-z0-9_.:-]+)\b/);
	return m?.[1] ?? "tool";
}

function getToolRecords(d: SubagentDetails): ToolCallRecord[] {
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

function getInnerCalls(r: ToolCallRecord): ToolCallRecord[] {
	return Array.isArray(r.innerCalls) ? r.innerCalls.filter((c) => c && typeof c === "object" && typeof c.summary === "string") : [];
}

function isModelPseudoCall(r: ToolCallRecord): boolean {
	return typeof r.name === "string" && r.name.startsWith("models.");
}

function innerRealToolCount(r: ToolCallRecord): number {
	if (typeof r.innerToolCount === "number") return r.innerToolCount;
	return getInnerCalls(r).filter((c) => !isModelPseudoCall(c)).length;
}

// Tool count = top-level non-codemode tool executions + real codemode inner tool executions
// (codemode wrappers are not double-counted; models.* model invocations are listed in the tree
// but excluded from the tool-call total).
function formatUsage(d: SubagentDetails): string {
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
		const legacyCount = typeof d.toolCount === "number" ? d.toolCount : Array.isArray(d.toolLog) ? d.toolLog.length : 0;
		toolPart = `${legacyCount} tool call${legacyCount === 1 ? "" : "s"}`;
	}
	const turns = Number(d.turns) || 0;
	const parts = [
		`${turns} turn${turns === 1 ? "" : "s"}`,
		toolPart,
		`↑${Number(d.input) || 0} ↓${Number(d.output) || 0}`,
	];
	if (typeof d.cost === "number" && Number.isFinite(d.cost) && d.cost > 0) parts.push(`$${d.cost.toFixed(4)}`);
	if (typeof d.durationMs === "number" && Number.isFinite(d.durationMs) && d.durationMs > 0) {
		parts.push(`${(d.durationMs / 1000).toFixed(1)}s`);
	}
	return parts.join(" · ");
}

function makeStatusHeader(d: SubagentDetails, theme: any): string {
	const status = d.status ?? "running";
	const icon =
		status === "running"
			? theme.fg("warning", "⏳")
			: status === "completed"
				? theme.fg("success", "✓")
				: status === "aborted"
					? theme.fg("warning", "⊘")
					: theme.fg("error", "✗");
	return (
		`${icon} ${theme.fg("toolTitle", theme.bold("subagent"))}` +
		theme.fg("muted", ` ${status}${d.model ? ` · ${sanitize(String(d.model))}` : ""}`)
	);
}

// Final width guard that slices only whole grapheme clusters and whole ANSI sequences.
function fitAnsiLine(s: string, maxCols: number): string {
	if (visibleWidth(s) <= maxCols) return s;
	let i = 0;
	let acc = 0;
	let out = "";
	const ansiRe = /\x1b\[[0-?]*[ -/]*[@-~]/y;
	while (i < s.length) {
		ansiRe.lastIndex = i;
		const m = ansiRe.exec(s);
		if (m) {
			out += m[0];
			i = ansiRe.lastIndex;
			continue;
		}
		let nextEsc = s.indexOf("\x1b", i);
		if (nextEsc === -1) nextEsc = s.length;
		if (nextEsc <= i) nextEsc = i + 1;
		const chunk = s.slice(i, nextEsc);
		let consumed = 0;
		for (const { segment } of graphemeSegmenter.segment(chunk)) {
			const w = visibleWidth(segment);
			if (acc + w > maxCols) return out;
			out += segment;
			acc += w;
			consumed += segment.length;
		}
		i = consumed > 0 ? i + consumed : nextEsc;
	}
	return out;
}

// Width-safe wrapping component with hanging indent and exact line caching. Wraps the whole
// string once through pi's wrapTextWithAnsi so SGR state is tracked and re-applied on every
// continuation line (and across newlines) natively, with no truncateToWidth and no \x1b[0m.
// Note: restPrefix is expected to be plain spaces (all callers use space indents).
class HangingText {
	private text: string;
	private firstPrefix: string;
	private restPrefix: string;
	private cachedWidth = -1;
	private cachedLines: string[] | undefined;
	private cachedFirst = "";
	private cachedRest = "";

	constructor(text = "", firstPrefix = "", restPrefix = "") {
		this.text = text;
		this.firstPrefix = firstPrefix;
		this.restPrefix = restPrefix;
	}

	setContent(text: string, firstPrefix: string, restPrefix: string): void {
		if (text === this.text && firstPrefix === this.firstPrefix && restPrefix === this.restPrefix) return;
		this.text = text;
		this.firstPrefix = firstPrefix;
		this.restPrefix = restPrefix;
		this.invalidate();
	}

	invalidate(): void {
		this.cachedWidth = -1;
		this.cachedLines = undefined;
	}

	render(width: number): string[] {
		const w = Math.max(1, Math.floor(width) || 1);
		if (
			this.cachedLines &&
			this.cachedWidth === w &&
			this.cachedFirst === this.firstPrefix &&
			this.cachedRest === this.restPrefix
		) {
			return this.cachedLines;
		}
		// Reserve at least 2 columns of text budget whenever the terminal is wide enough for a CJK glyph.
		const restCols = Math.min(this.restPrefix.length, Math.max(0, w - 2));
		const effRest = " ".repeat(restCols);
		const contBudget = Math.max(1, w - restCols);
		const firstW = visibleWidth(this.firstPrefix);
		const effFirst = firstW <= restCols && firstW < w ? this.firstPrefix : "";
		const wrapped = wrapTextWithAnsi(this.text, contBudget);
		const out: string[] = [];
		for (let i = 0; i < wrapped.length; i++) {
			const piece = wrapped[i];
			const prefix = i === 0 ? effFirst : effRest;
			const line = piece ? fitAnsiLine(prefix + piece, w) : "";
			out.push(line + " ".repeat(Math.max(0, w - visibleWidth(line))));
		}
		const result = out.length > 0 ? out : [" ".repeat(w)];
		this.cachedWidth = w;
		this.cachedLines = result;
		this.cachedFirst = this.firstPrefix;
		this.cachedRest = this.restPrefix;
		return result;
	}
}

function toolStatusPrefix(r: ToolCallRecord, theme: any): string {
	if (r.status === "error" || r.isError === true) return theme.fg("error", "✗ ");
	if (r.status === "running") return theme.fg("warning", "⏳ ");
	if (r.status === "cancelled") return theme.fg("warning", "⊘ ");
	return "";
}

function stringifyInlineArg(value: unknown): string {
	if (typeof value === "string") return truncateArgString(value, 2_048).replace(/\s+/g, " ").trim();
	try {
		return sanitize(JSON.stringify(value) ?? String(value)).replace(/\s+/g, " ").trim();
	} catch {
		return sanitize(String(value));
	}
}

function buildExpandedRowBody(r: ToolCallRecord, theme: any): string {
	const args = r.rawArgs && typeof r.rawArgs === "object" && !Array.isArray(r.rawArgs) ? r.rawArgs : {};
	const verb = (v: string) => theme.fg("toolTitle", theme.bold(v));
	const dur =
		typeof r.durationMs === "number" && Number.isFinite(r.durationMs) && r.status !== "running"
			? theme.fg("dim", `  ${formatDurationMs(r.durationMs)}`) : "";
	const errDetail =
		(typeof r.error === "string" || r.error) && r.status === "error"
			? theme.fg("dim", ` — ${truncateArgString(String(r.error), 120).replace(/\s+/g, " ").trim()}`)
			: "";
	const statusNote =
		(r.status === "error" ? theme.fg("dim", " (failed)") : r.status === "cancelled" ? theme.fg("dim", " (cancelled)") : "") +
		errDetail;

	if (r.name === "bash") {
		const cmd = typeof args.command === "string" ? sanitize(args.command).trim() : sanitize(r.summary.replace(/^\$ /, ""));
		const timeout = typeof args.timeout === "number" ? theme.fg("dim", ` (timeout ${args.timeout}s)`) : "";
		return `${theme.fg("toolOutput", `$ ${cmd}`)}${timeout}${statusNote}${dur}`;
	}
	if (r.name === "read") {
		const p = typeof args.path === "string" ? sanitize(args.path) : sanitize(r.summary.replace(/^read /, ""));
		let range = "";
		if (typeof args.offset === "number" || typeof args.limit === "number") {
			const start = typeof args.offset === "number" ? args.offset : 1;
			range = typeof args.limit === "number" ? `:${start}-${start + args.limit - 1}` : `:${start}`;
		}
		return `${verb("read")} ${theme.fg("toolOutput", shortenHome(p))}${range ? theme.fg("muted", range) : ""}${statusNote}${dur}`;
	}
	if (r.name === "grep") {
		if (typeof args.pattern === "string") {
			const glob = typeof args.glob === "string" && args.glob ? theme.fg("muted", ` (${sanitize(args.glob)})`) : "";
			const limit = typeof args.limit === "number" ? theme.fg("muted", ` limit ${args.limit}`) : "";
			return `${verb("grep")} ${theme.fg("accent", `/${sanitize(args.pattern)}/`)}${theme.fg("muted", ` in ${shortenHome(typeof args.path === "string" ? sanitize(args.path) : ".")}`)}${glob}${limit}${statusNote}${dur}`;
		}
		return `${theme.fg("toolOutput", sanitize(r.summary))}${statusNote}${dur}`;
	}
	if (r.name === "find") {
		if (typeof args.pattern === "string") {
			const limit = typeof args.limit === "number" ? theme.fg("muted", ` (limit ${args.limit})`) : "";
			return `${verb("find")} ${theme.fg("toolOutput", sanitize(args.pattern))}${theme.fg("muted", ` in ${shortenHome(typeof args.path === "string" ? sanitize(args.path) : ".")}`)}${limit}${statusNote}${dur}`;
		}
		return `${theme.fg("toolOutput", sanitize(r.summary))}${statusNote}${dur}`;
	}
	if (r.name === "ls") {
		const limit = typeof args.limit === "number" ? theme.fg("muted", ` (limit ${args.limit})`) : "";
		return `${verb("ls")} ${theme.fg("toolOutput", shortenHome(typeof args.path === "string" ? sanitize(args.path) : "."))}${limit}${statusNote}${dur}`;
	}
	if (r.name === "edit" || r.name === "write") {
		const p = typeof args.path === "string" ? sanitize(args.path) : sanitize(r.summary.slice(r.name.length).trim());
		const note = r.detailNote ? theme.fg("muted", ` (${sanitize(r.detailNote)})`) : "";
		return `${verb(r.name)} ${theme.fg("toolOutput", shortenHome(p))}${note}${statusNote}${dur}`;
	}
	if (r.name === "codemode") {
		if (typeof r.script === "string") {
			const innerCount = getInnerCalls(r).length + Math.max(0, Number(r.omittedInnerCalls) || 0);
			const durPart =
				typeof r.durationMs === "number" && r.status !== "running"
					? theme.fg("dim", ` · ${formatDurationMs(r.durationMs)}`)
					: "";
			return `${verb("codemode")}${durPart}${theme.fg("dim", ` · ${innerCount} inner call${innerCount === 1 ? "" : "s"}`)}${statusNote}`;
		}
		return `${theme.fg("toolOutput", sanitize(r.summary))}${statusNote}${dur}`;
	}

	// Generic extension / MCP tool fallback: bold header + indented key: value lines.
	let header = `${verb(r.name)}${statusNote}${dur}`;
	const entries = Object.entries(args).filter(([, v]) => v !== undefined).slice(0, 16);
	if (entries.length > 0) {
		for (const [k, v] of entries) {
			header += `\n${theme.fg("muted", `${sanitize(k)}: ${stringifyInlineArg(v)}`)}`;
		}
	} else if (r.summary !== r.name) {
		header += ` ${theme.fg("toolOutput", sanitize(r.summary).slice(r.name.length).trim())}`;
	}
	return header;
}

function codemodeScriptFence(code: string): string {
	let maxRun = 0;
	for (const m of code.matchAll(/`+/g)) maxRun = Math.max(maxRun, m[0].length);
	const fence = "`".repeat(Math.max(3, maxRun + 1));
	return `${fence}ts\n${code}\n${fence}`;
}

interface ExpandedCache {
	container: Container;
	mdTheme?: ReturnType<typeof getMarkdownTheme>;
	markdown?: Markdown;
	rowTextCache: Map<string, HangingText>;
	scriptCache: Map<string, Markdown>;
	headerText?: Text;
	paramText?: Text;
	toolLabelText?: Text;
	emptyToolsText?: Text;
	omittedText?: Text;
	diagLabelText?: Text;
	diagText?: HangingText;
	reportLabelText?: Text;
	reportPlainText?: HangingText;
	noticeText?: Text;
	usageText?: Text;
	lastSignature?: string;
	lastThemeSig?: string;
}

const expandedCaches = new WeakMap<Container, ExpandedCache>();

function summarizeInnerForSignature(r: ToolCallRecord): string {
	let argsHash = 0;
	try {
		if (r.rawArgs && typeof r.rawArgs === "object") argsHash = hashString(JSON.stringify(r.rawArgs));
	} catch {
		argsHash = -1;
	}
	const errStr = typeof r.error === "string" ? r.error : r.error ? String(r.error) : "";
	return [
		String(r.id),
		String(r.name),
		String(r.status),
		r.isError ? 1 : 0,
		r.durationMs ?? "",
		hashString(String(r.summary)),
		argsHash,
		String(r.detailNote ?? ""),
		hashString(errStr),
		r.innerToolCount ?? "",
		r.omittedInnerCalls ?? "",
	].join("|");
}

function renderExpandedResult(
	d: SubagentDetails,
	rawText: string,
	theme: any,
	context: any,
	isPartial: boolean,
): Container {
	let cache: ExpandedCache | undefined;
	const prev = context?.lastComponent;
	if (prev instanceof Container) cache = expandedCaches.get(prev);
	if (!cache) {
		const container = new Container();
		cache = { container, rowTextCache: new Map(), scriptCache: new Map() };
		expandedCaches.set(container, cache);
	}
	const mdTheme = (cache.mdTheme ??= getMarkdownTheme());

	const records = getToolRecords(d);
	const status = d.status ?? "running";
	const hasReportField = typeof d.reportText === "string";
	// Sanitize model/legacy text before handing it to Markdown so raw CSI/OSC/control codes
	// (including \x1b[0m background-breaking resets) cannot reach the terminal.
	const reportMdText = sanitize(hasReportField ? d.reportText! : status === "completed" ? rawText : "");
	const stderrRaw = typeof d.stderrTail === "string" ? sanitize(d.stderrTail).trim() : "";
	const errStr = typeof d.error === "string" ? d.error : d.error ? String(d.error) : "";
	const hasSavedFile = typeof d.fullReportPath === "string" && d.fullReportPath.length > 0 && existsSync(d.fullReportPath);

	const themeSig = [
		"toolTitle",
		"accent",
		"muted",
		"dim",
		"toolOutput",
		"success",
		"error",
		"warning",
		"mdHeading",
		"mdLink",
		"mdLinkUrl",
		"mdCode",
		"mdCodeBlock",
		"mdCodeBlockBorder",
		"mdQuote",
		"mdQuoteBorder",
		"mdHr",
		"mdListBullet",
	]
		.map((role) => String(theme.fg(role, "x")))
		.concat(
			String(theme.bold("x")),
			String(typeof theme.italic === "function" ? theme.italic("x") : ""),
			String(typeof theme.underline === "function" ? theme.underline("x") : ""),
			String(mdTheme.highlightCode ? mdTheme.highlightCode("const x = 1", "ts")[0] ?? "" : ""),
		)
		.join(";");
	const keyHintStr =
		typeof context?.keyHint === "function"
			? String(context.keyHint("app.tools.expand", "to collapse"))
			: "Ctrl+O to collapse";

	const recordSig = records
		.map(
			(r) =>
				`${summarizeInnerForSignature(r)}|${typeof r.script === "string" ? `${r.script.length}:${hashString(r.script)}` : -1}|${r.scriptTruncatedBytes ?? 0}|${getInnerCalls(r).map(summarizeInnerForSignature).join(",")}`,
		)
		.join(";");
	const signature = [
		status,
		String(d.model ?? ""),
		String(d.thinking ?? ""),
		String(d.cwd ?? ""),
		Array.isArray(d.toolsOverride) ? d.toolsOverride.join(",") : String(d.toolsOverride ?? ""),
		String(d.toolsOverride !== undefined),
		d.turns,
		d.input,
		d.output,
		d.cost,
		d.durationMs,
		hashString(errStr),
		String(d.stopReason ?? ""),
		String(d.exitCode ?? ""),
		String(d.signal ?? ""),
		String(d.fullReportPath ?? ""),
		hasSavedFile ? 1 : 0,
		d.reportTruncated ? 1 : 0,
		d.omittedToolCalls ?? 0,
		hashString(stderrRaw),
		reportMdText.length,
		hashString(reportMdText),
		reportMdText.slice(-32),
		!hasReportField ? hashString(rawText) : 0,
		records.length,
		recordSig,
		keyHintStr,
		Boolean(isPartial),
	].join("\u0002");

	let themeChanged = false;
	if (cache.lastSignature === signature && cache.lastThemeSig === themeSig) return cache.container;
	if (cache.lastThemeSig !== undefined && cache.lastThemeSig !== themeSig) themeChanged = true;
	const children: Array<{ render(width: number): string[]; invalidate?(): void }> = [];
	const activeRowKeys = new Set<string>();
	const activeScriptIds = new Set<string>();

	const getText = (field: "headerText" | "paramText" | "toolLabelText" | "emptyToolsText" | "omittedText" | "diagLabelText" | "reportLabelText" | "noticeText" | "usageText"): Text => {
		return (cache[field] ??= new Text("", 0, 0));
	};
	const getRow = (key: string): HangingText => {
		activeRowKeys.add(key);
		let row = cache.rowTextCache.get(key);
		if (!row) {
			row = new HangingText();
			cache.rowTextCache.set(key, row);
		}
		return row;
	};

	// 1. Status & model header + run parameters strip
	getText("headerText").setText(makeStatusHeader(d, theme));
	children.push(cache.headerText!);
	const params: string[] = [];
	if (d.thinking) params.push(`thinking: ${sanitize(String(d.thinking))}`);
	if (Array.isArray(d.toolsOverride)) {
		params.push(d.toolsOverride.length > 0 ? `tools: ${sanitize(d.toolsOverride.join(", "))}` : "tools: (none)");
	}
	if (d.cwd) params.push(`cwd: ${shortenHome(sanitize(d.cwd))}`);
	if (params.length > 0) {
		getText("paramText").setText(theme.fg("dim", params.join(" · ")));
		children.push(cache.paramText!);
	}

	// 2. Tool activity tree
	children.push(new Spacer(1));
	let codemodeCount = 0;
	let runningToolCount = 0;
	for (const r of records) {
		if (r.name === "codemode") {
			codemodeCount++;
		} else if (r.status === "running") {
			runningToolCount++;
		}
		if (r.status === "running") {
			for (const inner of getInnerCalls(r)) if (inner.status === "running") runningToolCount++;
		}
	}
	const label =
		`Tool activity (${records.length} call${records.length === 1 ? "" : "s"}${status === "running" ? " so far" : ""}` +
		`${codemodeCount > 0 ? ` · ${codemodeCount} codemode` : ""}${runningToolCount > 0 ? ` · ${runningToolCount} running` : ""})`;
	getText("toolLabelText").setText(theme.fg("dim", label));
	children.push(cache.toolLabelText!);

	if ((d.omittedToolCalls ?? 0) > 0) {
		getText("omittedText").setText(theme.fg("dim", `… ${d.omittedToolCalls} earlier tool calls omitted from stored log`));
		children.push(cache.omittedText!);
	}

	for (const r of records) {
		const topPrefix = toolStatusPrefix(r, theme);
		const topRest = topPrefix ? " ".repeat(visibleWidth(topPrefix)) : "  ";
		const row = getRow(`call:${r.id}`);
		row.setContent(buildExpandedRowBody(r, theme), topPrefix, topRest);
		children.push(row);

		if (r.name === "codemode" && typeof r.script === "string") {
			activeScriptIds.add(r.id);
			let scriptMd = cache.scriptCache.get(r.id);
			if (!scriptMd) {
				scriptMd = new Markdown("", 2, 0, mdTheme);
				cache.scriptCache.set(r.id, scriptMd);
			}
			const fenced = codemodeScriptFence(r.script);
			if (scriptMd.text !== fenced) scriptMd.setText(fenced);
			children.push(scriptMd);
			if ((r.scriptTruncatedBytes ?? 0) > 0) {
				const noteRow = getRow(`script-note:${r.id}`);
				const noteFull = theme.fg("dim", `[script truncated to 20 KB — remaining ${r.scriptTruncatedBytes} bytes]`);
				noteRow.setContent(noteFull, "  ", "  ");
				children.push(noteRow);
			}
		}

		const innerCalls = getInnerCalls(r);
		for (let i = 0; i < innerCalls.length; i++) {
			const inner = innerCalls[i];
			const guide = `  ${theme.fg("dim", i === innerCalls.length - 1 ? "└─ " : "├─ ")}`;
			const stPrefix = toolStatusPrefix(inner, theme);
			const firstPrefix = `${guide}${stPrefix}`;
			const restPrefix = " ".repeat(visibleWidth(firstPrefix));
			const innerRow = getRow(`inner:${r.id}:${inner.id || i}`);
			innerRow.setContent(buildExpandedRowBody(inner, theme), firstPrefix, restPrefix);
			children.push(innerRow);
		}
		if ((r.omittedInnerCalls ?? 0) > 0) {
			const omittedInner = getRow(`inner-omitted:${r.id}`);
			omittedInner.setContent(
				theme.fg("dim", `… ${r.omittedInnerCalls} inner calls omitted from stored log`),
				"  ",
				"    ",
			);
			children.push(omittedInner);
		}
	}
	if (records.length === 0) {
		getText("emptyToolsText").setText(theme.fg("dim", status === "running" ? "(no tool calls yet)" : "(no tool calls made)"));
		children.push(cache.emptyToolsText!);
	}

	// Prune caches for records no longer present so long sessions stay bounded.
	for (const key of cache.rowTextCache.keys()) {
		if (!activeRowKeys.has(key)) cache.rowTextCache.delete(key);
	}
	for (const key of cache.scriptCache.keys()) {
		if (!activeScriptIds.has(key)) cache.scriptCache.delete(key);
	}

	// 3. Error / diagnostics block (failed or aborted only)
	if (status === "failed" || status === "aborted") {
		const diagLines: string[] = [];
		const facts: string[] = [];
		if (d.exitCode !== undefined && d.exitCode !== null) facts.push(`exit code ${d.exitCode}`);
		if (d.signal) facts.push(`signal ${sanitize(d.signal)}`);
		if (d.stopReason) facts.push(`stopReason: ${sanitize(d.stopReason)}`);
		if (facts.length > 0) diagLines.push(theme.fg("muted", facts.join(" · ")));
		if (errStr) {
			const cleanErr = sanitize(errStr).trim();
			if (cleanErr) {
				diagLines.push(
					status === "aborted"
						? theme.fg("warning", cleanErr)
						: theme.fg("error", cleanErr),
				);
			}
		}
		if (stderrRaw && !(errStr.includes("\n\nstderr:\n") && !d.stderrTail)) {
			diagLines.push(theme.fg("dim", "stderr (last 4 KB):"));
			for (const line of stderrRaw.split("\n")) diagLines.push(theme.fg("muted", line));
		}
		if (diagLines.length > 0) {
			children.push(new Spacer(1));
			getText("diagLabelText").setText(theme.fg("dim", "Diagnostics"));
			children.push(cache.diagLabelText!);
			const diagText = (cache.diagText ??= new HangingText("", "", "  "));
			diagText.setContent(diagLines.join("\n"), "", "  ");
			children.push(diagText);
		}
	}

	// 4. Report section (full Markdown report, partial report, or plain error text)
	children.push(new Spacer(1));
	getText("reportLabelText").setText(theme.fg("dim", "Report"));
	children.push(cache.reportLabelText!);

	if (reportMdText && reportMdText.trim()) {
		const reportMd = (cache.markdown ??= new Markdown("", 0, 0, mdTheme));
		if (reportMd.text !== reportMdText) reportMd.setText(reportMdText);
		children.push(reportMd);
	} else {
		let plain = "";
		if (status === "running") plain = theme.fg("dim", "(running — report appears here when the subagent finishes)");
		else if (!hasReportField && status !== "completed") {
			plain = theme.fg("error", sanitize(rawText).trim() || "(no final report produced)");
		} else plain = theme.fg("dim", "(no final report produced)");
		const plainComp = (cache.reportPlainText ??= new HangingText("", "", "  "));
		plainComp.setContent(plain, "", "  ");
		children.push(plainComp);
	}
	if (hasSavedFile && d.fullReportPath) {
		getText("noticeText").setText(
			theme.fg("dim", d.reportTruncated ? "Full report saved (truncated inline): " : "Full error output saved: ") +
				theme.fg("accent", sanitize(d.fullReportPath)) +
				theme.fg("dim", " (open with read)"),
		);
		children.push(cache.noticeText!);
	} else if (d.reportTruncated) {
		getText("noticeText").setText(
			theme.fg("dim", "Report truncated inline (full temporary report file is unavailable)"),
		);
		children.push(cache.noticeText!);
	}

	// 5. Usage footer
	children.push(new Spacer(1));
	getText("usageText").setText(`${theme.fg("dim", `${formatUsage(d)} · `)}${keyHintStr}`);
	children.push(cache.usageText!);

	cache.container.children = children;
	cache.lastSignature = signature;
	cache.lastThemeSig = themeSig;
	if (themeChanged) cache.container.invalidate();
	return cache.container;
}

export default function (pi: ExtensionAPI) {
	const active = new Set<ChildProcess>();

	pi.on("session_shutdown", () => {
		for (const proc of active) killTree(proc);
		active.clear();
	});

	// Opportunistically clean saved full-report temp files older than 24 hours.
	pi.on("session_start", () => {
		try {
			const dir = tmpdir();
			const cutoff = Date.now() - 24 * 60 * 60 * 1000;
			for (const name of readdirSync(dir)) {
				if (!name.startsWith("pi-subagent-report-") || !name.endsWith(".md")) continue;
				const full = path.join(dir, name);
				try {
					if (statSync(full).mtimeMs < cutoff) unlinkSync(full);
				} catch {
					/* ignore races or permission issues */
				}
			}
		} catch {
			/* ignore temp dir scan failure */
		}
	});

	pi.registerTool({
		name: "subagent",
		label: "Subagent",
		description: [
			"Run one self-contained task in an isolated one-shot pi subprocess and return its final report.",
			"Use for noisy exploration (keep raw output out of your context), independent reviews/second opinions, parallel fan-out (multiple calls in one turn or codemode Promise.all), or delegated edits.",
			"Subagents cannot spawn further subagents and cannot be steered mid-run.",
		].join(" "),
		parameters: SubagentParams,

		async execute(_toolCallId, params, signal, onUpdate, ctx) {
			if (params.tools?.some((t) => t.startsWith("+") || t.startsWith("-"))) {
				throw new Error("subagent `tools` entries must be plain tool names (no + or - modifier prefixes).");
			}
			const cwd = params.cwd ? path.resolve(ctx.cwd, params.cwd) : ctx.cwd;
			const model = params.model?.trim() || DEFAULT_MODEL;
			// Omit --thinking unless explicitly requested so pi applies modelThinkingLevels from settings.json.
			const thinking = params.thinking;
			const activeTools = pi.getActiveTools();
			const defaultTools = [
				...pi
					.getAllTools()
					.filter((t) => activeTools.includes(t.name) || t.exposure === "codemode" || t.exposure === "deferred")
					.map((t) => t.name),
				"codemode", // ensure codemode is enabled in subagents by default
			];
			const tools = [...new Set((params.tools ?? defaultTools).filter(Boolean))].filter((t) => t !== "subagent");

			// By default pi keeps MCP tools even with --tools; exclude them when an explicit
			// allowlist asks for no MCP tools. Default inheritance keeps MCP tools available.
			const excludeMcp = params.tools !== undefined && !tools.some((t) => t.startsWith("mcp__"));
			const excludeTools = excludeMcp ? "subagent,mcp__*" : "subagent";

			const args = ["--mode", "json", "-p", "--no-session", "--exclude-tools", excludeTools];
			if (model) args.push("--model", model);
			if (thinking) args.push("--thinking", thinking);
			if (tools.length > 0) args.push("--tools", tools.join(","));
			else if (params.tools) args.push("--no-tools"); // explicit empty allowlist: no tools, not defaults
			if (params.systemPrompt?.trim()) args.push("--append-system-prompt", params.systemPrompt);
			// Only extend the parent's project trust to cwds inside the parent project.
			const relCwd = path.relative(ctx.cwd, cwd);
			if (ctx.isProjectTrusted() && relCwd !== ".." && !relCwd.startsWith(`..${path.sep}`) && !path.isAbsolute(relCwd)) {
				args.push("--approve");
			}

			const details: SubagentDetails = {
				status: "running",
				model,
				thinking,
				cwd: params.cwd ? cwd : undefined,
				toolsOverride: params.tools ? [...params.tools] : undefined,
				turns: 0,
				input: 0,
				output: 0,
				cost: 0,
				contextTokens: 0,
				durationMs: 0,
				reportText: "",
			};
			const startedAt = Date.now();
			let finalText = "";
			let lastError = "";
			let lastStopReason = "";
			let stderr = "";
			let wasAborted = false;
			let report = "";
			let streamDone = false;
			let emitTimer: ReturnType<typeof setTimeout> | undefined;
			let lastEmitAt = 0;

			// Structured tool call tracking: real child tool_execution_* events carry parentToolCallId
			// for codemode inner calls (ids look like `<codemodeId>/<n>`), so nesting is exact. Codemode's
			// own details.calls snapshots supply canonical inner order, durations, and models.* pseudo-calls.
			const tracked = new Map<string, { record: ToolCallRecord; startedAt: number }>();
			const seenOrder: string[] = [];
			const parentOf = new Map<string, string>();
			const codemodeSnapshots = new Map<string, Array<Record<string, any>>>();
			const synthRecords = new Map<string, ToolCallRecord>();
			const endedIds = new Set<string>();
			const usage = {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			};

			const normCodemodeStatus = (s: unknown): ToolCallStatus => {
				if (s === "running") return "running";
				if (s === "error") return "error";
				if (s === "cancelled") return "cancelled";
				return "done"; // "done" / "ok" / unknown completed states
			};
			const parsePreviewArgs = (v: unknown): Record<string, unknown> | undefined => {
				if (v && typeof v === "object" && !Array.isArray(v)) return v as Record<string, unknown>;
				if (typeof v === "string") {
					try {
						const parsed = JSON.parse(v);
						if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed;
					} catch {
						/* preview string may be length-clipped */
					}
				}
				return undefined;
			};

			const computeInnerCalls = (cmId: string, children: ToolCallRecord[]): ToolCallRecord[] => {
				const ordered: ToolCallRecord[] = [];
				const usedIds = new Set<string>();
				const byName = new Map<string, ToolCallRecord[]>();
				for (const ch of children) {
					const list = byName.get(ch.name) ?? [];
					list.push(ch);
					byName.set(ch.name, list);
				}
				// Monotonic cursors over unused items (invariant: everything before cursor is in usedIds)
				// avoid O(N^2) children.find scans when hundreds of inner calls run in parallel.
				const nameCursor = new Map<string, number>();
				let anyCursor = 0;
				const takeFromList = (
					list: ToolCallRecord[],
					getCursor: () => number,
					setCursor: (n: number) => void,
				): ToolCallRecord | undefined => {
					let idx = getCursor();
					while (idx < list.length && usedIds.has(list[idx].id)) idx++;
					if (idx >= list.length) {
						setCursor(list.length);
						return undefined;
					}
					const found = list[idx];
					usedIds.add(found.id);
					setCursor(idx + 1);
					return found;
				};
				const takeForName = (name: string) => {
					const list = byName.get(name);
					return list
						? takeFromList(list, () => nameCursor.get(name) ?? 0, (n) => nameCursor.set(name, n))
						: undefined;
				};
				const takeAny = () => takeFromList(children, () => anyCursor, (n) => (anyCursor = n));
				const applySnapshotFields = (rec: ToolCallRecord, st: ToolCallStatus, dur?: number, err?: string) => {
					// A real tool_execution_end (or final process exit settle) is authoritative over
					// codemode snapshot status/duration (e.g. un-awaited tool marked cancelled by script return).
					if (!endedIds.has(rec.id) && !streamDone) {
						if (rec.status === "running" || st !== "running") rec.status = st;
						if (dur !== undefined) rec.durationMs = dur;
					}
					if (err && rec.status === "error") rec.error = err;
				};

				const snap = codemodeSnapshots.get(cmId) ?? [];
				snap.forEach((c, idx) => {
					if (!c || typeof c !== "object") return;
					const cid = typeof c.id === "string" ? c.id : "";
					const st = normCodemodeStatus(c.status);
					const dur = typeof c.durationMs === "number" ? c.durationMs : undefined;
					const err = typeof c.error === "string" ? sanitize(c.error) : undefined;

					if (cid && tracked.has(cid) && parentOf.get(cid) === cmId) {
						const rec = tracked.get(cid)!.record;
						applySnapshotFields(rec, st, dur, err);
						usedIds.add(cid);
						ordered.push(rec);
						return;
					}
					if (cid.endsWith("/?")) {
						const cName = typeof c.name === "string" ? c.name : "";
						const match = (cName ? takeForName(cName) : undefined) ?? takeAny();
						if (match) {
							applySnapshotFields(match, st, dur, err);
							ordered.push(match);
							return;
						}
					}
					// models.* pseudo-calls (no tool_execution_start) or unobserved inner calls: synthesize
					// with a stable key so repeated snapshots reuse the same logical record without duplicates.
					const key = cid && !cid.endsWith("/?") ? `cm-detail:${cid}` : `cm-slot:${cmId}:${idx}`;
					const parsed = parsePreviewArgs(c.args);
					let synth = synthRecords.get(key);
					if (!synth) {
						const name = String(c.name || "tool");
						const summary =
							name.startsWith("models.") && typeof c.args === "string"
								? `${name} ${sanitize(c.args)}`
								: parsed
									? formatToolCall(name, parsed)
									: typeof c.args === "string" && c.args
										? `${name} ${truncateArgString(c.args, 200)}`
										: name;
						const raw = parsed ? compactRawArgs(name, parsed) : undefined;
						synth = {
							id: key,
							name,
							summary,
							...(raw && Object.keys(raw).length > 0 ? { rawArgs: raw } : {}),
							status: st,
						};
						synthRecords.set(key, synth);
					}
					applySnapshotFields(synth, st, dur, err);
					ordered.push(synth);
				});
				for (const ch of children) {
					if (!usedIds.has(ch.id)) ordered.push(ch);
				}
				return ordered;
			};

			// Only nest under a tracked codemode parent; children of other tools (ctx.executeTool
			// with non-codemode caller) or unknown parents stay top-level so they are never lost.
			const nestedParentOf = (id: string): string | undefined => {
				const p = parentOf.get(id);
				return p && tracked.get(p)?.record.name === "codemode" ? p : undefined;
			};

			const cloneForStorage = (r: ToolCallRecord): ToolCallRecord => {
				const copy: ToolCallRecord = { ...r };
				if (r.rawArgs) copy.rawArgs = { ...r.rawArgs };
				if (r.innerCalls !== undefined) {
					const inner = getInnerCalls(r);
					if (inner.length > MAX_STORED_INNER_PER_CODEMODE) {
						const headCount = 64;
						const tailCount = MAX_STORED_INNER_PER_CODEMODE - headCount;
						copy.innerCalls = [...inner.slice(0, headCount), ...inner.slice(-tailCount)].map((c) => ({ ...c }));
						copy.omittedInnerCalls = inner.length - MAX_STORED_INNER_PER_CODEMODE;
					} else {
						copy.innerCalls = inner.map((c) => ({ ...c }));
						delete copy.omittedInnerCalls;
					}
				}
				return copy;
			};

			const syncDetailsToolCalls = () => {
				const childrenByParent = new Map<string, ToolCallRecord[]>();
				for (const id of seenOrder) {
					const t = tracked.get(id);
					if (!t) continue;
					if (t.record.status === "running") t.record.durationMs = Date.now() - t.startedAt;
					const pid = nestedParentOf(id);
					if (pid) {
						const arr = childrenByParent.get(pid) ?? [];
						arr.push(t.record);
						childrenByParent.set(pid, arr);
					}
				}
				for (const t of tracked.values()) {
					if (t.record.name === "codemode") {
						const inner = computeInnerCalls(t.record.id, childrenByParent.get(t.record.id) ?? []);
						t.record.innerCalls = inner;
						t.record.innerToolCount = inner.filter((c) => !isModelPseudoCall(c)).length;
					}
				}
				const allTop: ToolCallRecord[] = [];
				for (const id of seenOrder) {
					const t = tracked.get(id);
					if (t && !nestedParentOf(id)) allTop.push(t.record);
				}
				const topNonCode = allTop.filter((r) => r.name !== "codemode").length;
				const innerTotal = allTop.reduce((sum, r) => sum + (r.name === "codemode" ? innerRealToolCount(r) : 0), 0);
				let stored = allTop;
				if (allTop.length > MAX_STORED_TOP_LEVEL_CALLS) {
					stored = [...allTop.slice(0, 100), ...allTop.slice(-(MAX_STORED_TOP_LEVEL_CALLS - 100))];
				}
				const omitted = allTop.length - stored.length;
				if (omitted > 0) details.omittedToolCalls = omitted;
				else delete details.omittedToolCalls;
				details.toolCalls = stored.map(cloneForStorage);
				details.toolInnerCount = innerTotal;
				details.toolCount = topNonCode + innerTotal;
			};

			const emitNow = () => {
				if (emitTimer) {
					clearTimeout(emitTimer);
					emitTimer = undefined;
				}
				lastEmitAt = Date.now();
				if (details.status === "running") {
					details.durationMs = Date.now() - startedAt;
					details.reportText = truncateHead(finalText).content;
				}
				syncDetailsToolCalls();
				onUpdate?.({
					content: [{ type: "text", text: details.status === "running" ? finalText || "(running...)" : report }],
					details: { ...details },
				});
			};

			const scheduleUpdate = (force = false) => {
				if (streamDone || !onUpdate) return;
				if (force) {
					emitNow();
					return;
				}
				const elapsed = Date.now() - lastEmitAt;
				if (elapsed >= UPDATE_THROTTLE_MS) {
					emitNow();
					return;
				}
				if (!emitTimer) {
					emitTimer = setTimeout(() => {
						emitTimer = undefined;
						if (!streamDone) emitNow();
					}, Math.max(1, UPDATE_THROTTLE_MS - elapsed));
					emitTimer.unref?.();
				}
			};

			const outcome = await new Promise<{ code: number | null; signal: string | null; spawnError?: Error }>((resolve) => {
				const invocation = getPiInvocation(args);
				const proc = spawn(invocation.command, invocation.args, {
					cwd,
					shell: false,
					detached: process.platform !== "win32",
					stdio: ["pipe", "pipe", "pipe"],
				});
				active.add(proc);

				// Reap child if this parent process is hard-killed (SIGKILL/crash) without lifecycle hooks.
				let watcher: ChildProcess | undefined;
				if (process.platform !== "win32" && proc.pid !== undefined) {
					const script = [
						`while kill -0 ${proc.pid} 2>/dev/null; do`,
						`  if ! kill -0 ${process.pid} 2>/dev/null; then`,
						`    kill -TERM -${proc.pid} ${proc.pid} 2>/dev/null`,
						`    pkill -TERM -P ${proc.pid} 2>/dev/null`,
						`    sleep 2`,
						`    pkill -KILL -P ${proc.pid} 2>/dev/null`,
						`    kill -KILL -${proc.pid} ${proc.pid} 2>/dev/null`,
						`    break`,
						`  fi`,
						`  sleep 0.5`,
						`done`,
					].join("\n");
					try {
						watcher = spawn("sh", ["-c", script], { detached: true, stdio: "ignore" });
						watcher.on("error", () => {});
						watcher.unref();
					} catch {
						/* ignore */
					}
				}

				let settled = false;
				let exitTimer: ReturnType<typeof setTimeout> | undefined;
				let buffer = "";
				const decoder = new StringDecoder("utf8");

				const handleLine = (line: string) => {
					if (settled || !line.trim()) return;
					let event: Record<string, any>;
					try {
						event = JSON.parse(line);
					} catch {
						return; // partial or non-JSON line
					}
					if (event.type === "tool_execution_start") {
						const id = String(event.toolCallId ?? "");
						if (!id) return;
						const toolName = String(event.toolName || "tool");
						const argsObj = event.args && typeof event.args === "object" ? event.args : undefined;
						let entry = tracked.get(id);
						if (!entry) {
							entry = { record: buildToolRecord(id, toolName, argsObj), startedAt: Date.now() };
							tracked.set(id, entry);
							seenOrder.push(id);
						}
						let pid =
							typeof event.parentToolCallId === "string" &&
							event.parentToolCallId &&
							event.parentToolCallId !== id
								? event.parentToolCallId
								: undefined;
						if (!pid && toolName !== "codemode") {
							// Fallback when parentToolCallId is absent (e.g. older pi versions).
							const runningCm: string[] = [];
							for (const [k, t] of tracked) {
								if (t.record.name === "codemode" && t.record.status === "running") runningCm.push(k);
							}
							const prefixMatches = runningCm.filter((cmId) => id.startsWith(`${cmId}/`));
							if (prefixMatches.length === 1) pid = prefixMatches[0];
						}
						if (pid) parentOf.set(id, pid);
						scheduleUpdate();
					} else if (event.type === "tool_execution_update") {
						const id = String(event.toolCallId ?? "");
						const t = tracked.get(id);
						if (t && t.record.name === "codemode") {
							const calls = event.partialResult?.details?.calls;
							if (Array.isArray(calls)) codemodeSnapshots.set(id, calls);
						}
						scheduleUpdate();
					} else if (event.type === "tool_execution_end") {
						const id = String(event.toolCallId ?? "");
						const t = tracked.get(id);
						endedIds.add(id);
						if (t) {
							t.record.status = event.isError ? "error" : "done";
							t.record.isError = Boolean(event.isError);
							t.record.durationMs =
								typeof event.durationMs === "number" ? event.durationMs : Math.max(0, Date.now() - t.startedAt);
							if (event.isError && t.record.name !== "codemode") {
								const errText = textOf(event.result);
								if (errText) t.record.error = truncateArgString(errText, 200).replace(/\s+/g, " ").trim();
							}
							if (t.record.name === "codemode") {
								const calls = event.result?.details?.calls;
								if (Array.isArray(calls)) codemodeSnapshots.set(id, calls);
							}
						}
						scheduleUpdate();
					} else if (event.type === "message_end" && event.message?.role === "assistant") {
						const m = event.message;
						details.turns++;
						if (m.usage) {
							details.input += m.usage.input ?? 0;
							details.output += m.usage.output ?? 0;
							details.cost += m.usage.cost?.total ?? 0;
							details.contextTokens = m.usage.totalTokens ?? 0;
							usage.input += m.usage.input ?? 0;
							usage.output += m.usage.output ?? 0;
							usage.cacheRead += m.usage.cacheRead ?? 0;
							usage.cacheWrite += m.usage.cacheWrite ?? 0;
							usage.totalTokens += m.usage.totalTokens ?? 0;
							usage.cost.input += m.usage.cost?.input ?? 0;
							usage.cost.output += m.usage.cost?.output ?? 0;
							usage.cost.cacheRead += m.usage.cost?.cacheRead ?? 0;
							usage.cost.cacheWrite += m.usage.cost?.cacheWrite ?? 0;
							usage.cost.total += m.usage.cost?.total ?? 0;
						}
						details.model = m.provider && m.model ? `${m.provider}/${m.model}` : details.model;
						finalText = textOf(m) || finalText;
						lastError = m.errorMessage ?? "";
						lastStopReason = m.stopReason ?? "";
						if (lastStopReason === "aborted") wasAborted = true;
						scheduleUpdate(true);
					}
				};

				const finish = (result: { code: number | null; signal: string | null; spawnError?: Error }) => {
					if (settled) return;
					settled = true;
					streamDone = true;
					if (emitTimer) {
						clearTimeout(emitTimer);
						emitTimer = undefined;
					}
					if (exitTimer) clearTimeout(exitTimer);
					watcher?.kill();
					active.delete(proc);
					signal?.removeEventListener("abort", onAbort);
					resolve(result);
				};

				const onAbort = () => {
					wasAborted = true;
					killTree(proc);
				};

				proc.stdout.on("data", (chunk: Buffer) => {
					if (settled) return;
					const parts = (buffer + decoder.write(chunk)).split("\n");
					buffer = parts.pop() ?? "";
					for (const line of parts) handleLine(line);
				});
				proc.stderr.on("data", (chunk: Buffer) => {
					if (!settled) stderr = (stderr + chunk.toString("utf8")).slice(-16_384);
				});
				proc.on("error", (error) => finish({ code: null, signal: null, spawnError: error }));
				proc.on("exit", () => {
					// Resolve shortly after exit even if a surviving grandchild holds stdout/stderr open.
					exitTimer = setTimeout(() => {
						proc.stdout.destroy();
						proc.stderr.destroy();
						finish({ code: proc.exitCode, signal: proc.signalCode });
					}, 1500);
					exitTimer.unref();
				});
				proc.on("close", (code, sig) => {
					if (settled) return;
					buffer += decoder.end();
					if (buffer.trim()) handleLine(buffer);
					finish({ code, signal: sig });
				});
				proc.stdin.on("error", () => {}); // ignore EPIPE if child exits early
				proc.stdin.end(params.task, "utf8");

				if (signal?.aborted) onAbort();
				else signal?.addEventListener("abort", onAbort, { once: true });
			});

			streamDone = true;
			if (emitTimer) {
				clearTimeout(emitTimer);
				emitTimer = undefined;
			}
			details.durationMs = Date.now() - startedAt;
			details.exitCode = outcome.code;
			if (outcome.signal) details.signal = outcome.signal;
			if (lastStopReason) details.stopReason = lastStopReason;
			if (stderr) details.stderrTail = stderr.slice(-STDERR_TAIL_CHARS);

			let failureSummary = "";
			if (wasAborted) {
				details.status = "aborted";
				failureSummary = lastError || "Subagent aborted.";
				report = failureSummary;
			} else if (outcome.spawnError || outcome.signal || outcome.code !== 0) {
				details.status = "failed";
				const reason =
					outcome.spawnError?.message ??
					(outcome.signal ? `terminated by signal ${outcome.signal}` : lastError || `exited with code ${outcome.code}`);
				failureSummary = `Subagent failed (${reason}).`;
				report = `${failureSummary}${stderr.trim() ? `\n\nstderr:\n${stderr.trim()}` : ""}`;
			} else if (lastStopReason === "error" || (lastError && !finalText)) {
				details.status = "failed";
				failureSummary = `Subagent failed: ${lastError || "stopReason error"}`;
				report = `${failureSummary}${stderr.trim() ? `\n\nstderr:\n${stderr.trim()}` : ""}`;
			} else {
				details.status = "completed";
				report = finalText || "(subagent produced no text output)";
			}
			details.error = details.status === "completed" ? undefined : failureSummary;

			// Settle leftover running records so no stale spinners remain after close/exit.
			for (const t of tracked.values()) {
				if (t.record.status === "running") {
					t.record.status = details.status === "completed" ? "done" : "cancelled";
					t.record.durationMs = Math.max(0, Date.now() - t.startedAt);
				}
			}
			const cappedReportText = truncateHead(finalText);
			details.reportText = cappedReportText.content;

			const initial = truncateHead(report);
			const reportWasTruncated = details.status === "completed" ? initial.truncated : cappedReportText.truncated;
			if (reportWasTruncated) details.reportTruncated = true;

			if (initial.truncated || reportWasTruncated) {
				// Save full untruncated report text (or full diagnostics if only diagnostics hit the cap).
				const fullToSave =
					details.status === "completed"
						? report
						: cappedReportText.truncated
							? finalText
							: report;
				let savedPath: string | undefined;
				try {
					const tmpPath = path.join(tmpdir(), `pi-subagent-report-${randomBytes(6).toString("hex")}.md`);
					writeFileSync(tmpPath, fullToSave, { mode: 0o600 });
					savedPath = tmpPath;
					details.fullReportPath = tmpPath;
				} catch {
					/* temp file unavailable: render visible inline-truncation notice without path */
				}
				if (details.status === "completed" && initial.truncated) {
					const body = truncateHead(report, { maxBytes: DEFAULT_MAX_BYTES - 1024, maxLines: DEFAULT_MAX_LINES - 2 });
					details.reportText = body.content;
				}
				if (initial.truncated) {
					const body = truncateHead(report, { maxBytes: DEFAULT_MAX_BYTES - 1024, maxLines: DEFAULT_MAX_LINES - 2 });
					const notice = savedPath
						? `full report saved to ${savedPath}`
						: "ask the subagent to write large artifacts to a file and return its path";
					report = `${body.content}\n\n[Output truncated to ${Math.round(DEFAULT_MAX_BYTES / 1024)} KB — ${notice}.]`;
				}
			}
			syncDetailsToolCalls();

			return {
				content: [{ type: "text", text: report }],
				details: { ...details, isError: details.status !== "completed" },
				isError: details.status !== "completed",
				usage,
			};
		},

		renderCall(args, theme, context) {
			// Show the full prompt (Text wraps it to the session width); never slice it off.
			const text = (context?.lastComponent instanceof Text ? context.lastComponent : undefined) ?? new Text("", 0, 0);
			const fullTask = args.task ? sanitize(args.task).trim() : "...";
			let content = theme.fg("toolTitle", theme.bold("subagent")) + "\n" + theme.fg("toolOutput", fullTask);
			const meta = [
				args.model ? `model: ${sanitize(String(args.model))}` : undefined,
				Array.isArray(args.tools) ? `tools: ${sanitize(args.tools.join(", "))}` : undefined,
			].filter(Boolean);
			if (meta.length) content += `\n${theme.fg("muted", meta.join("  ·  "))}`;
			text.setText(content);
			return text;
		},

		renderResult(result, { expanded, isPartial }, theme, context) {
			const d = result.details as SubagentDetails | undefined;
			const rawText = (Array.isArray(result.content) ? result.content : [])
				.filter((c): c is { type: string; text: string } => c && c.type === "text" && typeof c.text === "string")
				.map((c) => c.text)
				.join("\n")
				.trim();
			if (!d || typeof d !== "object") return new Text(sanitize(rawText) || "(no output)", 0, 0);

			if (expanded) {
				return renderExpandedResult(d, rawText, theme, context, Boolean(isPartial ?? context?.isPartial));
			}

			// Collapsed card: top-level records only (codemode inner calls nested in Ctrl+O with a
			// render-time inner-count badge here). Budget unchanged: at most 12 visual rows for the
			// tool log (11 + a hint row when overflowing). Error and usage footer stay pinned below.
			const cleanSummaries = getToolRecords(d).map((r) => {
				const innerCount = getInnerCalls(r).length + Math.max(0, Number(r.omittedInnerCalls) || 0);
				return r.name === "codemode" && innerCount > 0 ? `${r.summary} (${innerCount} inner)` : r.summary;
			});
			const makeHeader = () => makeStatusHeader(d, theme);

			const MAX_TOOL_ROWS = 12;
			let cachedWidth = -1;
			let cachedLines: string[] | undefined;
			return {
				invalidate() {
					cachedWidth = -1;
					cachedLines = undefined;
				},
				render(width: number): string[] {
					if (width === cachedWidth && cachedLines) return cachedLines;
					const w = Math.max(1, width);
					const hardFit = (line: string) => truncateToWidth(line, w, "");
					const lines = [hardFit(makeHeader())];

					const allRows: string[] = [];
					for (const summary of cleanSummaries) {
						for (const r of formatActivityRows(normalizeToolLine(summary), w - 2)) {
							let text = theme.fg("muted", `  ${r.indent}${r.head}`);
							if (r.spliced) {
								text += r.tail
									? theme.fg("dim", " … ") + theme.fg("muted", r.tail)
									: theme.fg("dim", " …");
							}
							allRows.push(hardFit(text));
						}
					}

					if (allRows.length > MAX_TOOL_ROWS) {
						const shown = allRows.slice(-(MAX_TOOL_ROWS - 1));
						const skipped = allRows.length - shown.length;
						lines.push(hardFit(`  ${theme.fg("dim", `… ${skipped} earlier lines (Ctrl+O)`)}`));
						lines.push(...shown);
					} else {
						lines.push(...allRows);
					}

					if (d.status !== "running" && d.status !== "completed" && d.error) {
						lines.push(hardFit(`  ${theme.fg("error", sanitize(d.error).split("\n")[0])}`));
					}
					lines.push(hardFit(theme.fg("dim", formatUsage(d))));
					cachedWidth = width;
					cachedLines = lines;
					return lines;
				},
			};
		},
	});
}
