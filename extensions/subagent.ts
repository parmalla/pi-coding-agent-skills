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
import { existsSync, readFileSync, readdirSync } from "node:fs";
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
import { homedir } from "node:os";
import { Container, Markdown, Spacer, Text, truncateToWidth, visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { Type } from "typebox";

// Default model for subagents, regardless of the parent session's model.
// Change this line (or pass `model` per call) to switch models.
const DEFAULT_MODEL = "opencode-go/deepseek-v4.1-flash";

type RunStatus = "running" | "completed" | "failed" | "aborted";

interface SubagentDetails {
	status: RunStatus;
	model?: string;
	toolLog: string[];
	turns: number;
	input: number;
	output: number;
	cost: number;
	contextTokens: number;
	durationMs: number;
	error?: string;
	isError?: boolean;
}

function sanitize(text: string): string {
	return text.replace(/\t/g, "  ").replace(/\x1b\[[0-9;]*m|[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, "");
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

function formatUsage(d: SubagentDetails): string {
	const toolCount = Array.isArray(d.toolLog) ? d.toolLog.length : 0;
	const parts = [
		`${d.turns} turn${d.turns === 1 ? "" : "s"}`,
		`${toolCount} tool calls`,
		`↑${d.input} ↓${d.output}`,
	];
	if (d.cost > 0) parts.push(`$${d.cost.toFixed(4)}`);
	if (d.durationMs > 0) parts.push(`${(d.durationMs / 1000).toFixed(1)}s`);
	return parts.join(" · ");
}

export default function (pi: ExtensionAPI) {
	const active = new Set<ChildProcess>();

	pi.on("session_shutdown", () => {
		for (const proc of active) killTree(proc);
		active.clear();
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
				toolLog: [],
				turns: 0,
				input: 0,
				output: 0,
				cost: 0,
				contextTokens: 0,
				durationMs: 0,
			};
			const startedAt = Date.now();
			let finalText = "";
			let lastError = "";
			let lastStopReason = "";
			let stderr = "";
			let wasAborted = false;
			const usage = {
				input: 0,
				output: 0,
				cacheRead: 0,
				cacheWrite: 0,
				totalTokens: 0,
				cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
			};

			const emitUpdate = () => {
				details.durationMs = Date.now() - startedAt;
				onUpdate?.({
					content: [{ type: "text", text: finalText || "(running...)" }],
					details: { ...details },
				});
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
						details.toolLog.push(formatToolCall(event.toolName, event.args));
						if (details.toolLog.length > 200) details.toolLog.splice(0, details.toolLog.length - 200);
						emitUpdate();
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
						emitUpdate();
					}
				};

				const finish = (result: { code: number | null; signal: string | null; spawnError?: Error }) => {
					if (settled) return;
					settled = true;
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

			details.durationMs = Date.now() - startedAt;
			let report: string;
			if (wasAborted) {
				details.status = "aborted";
				report = lastError || "Subagent aborted.";
			} else if (outcome.spawnError || outcome.signal || outcome.code !== 0) {
				details.status = "failed";
				const reason =
					outcome.spawnError?.message ??
					(outcome.signal ? `terminated by signal ${outcome.signal}` : lastError || `exited with code ${outcome.code}`);
				report = `Subagent failed (${reason}).${stderr.trim() ? `\n\nstderr:\n${stderr.trim()}` : ""}`;
			} else if (lastStopReason === "error" || (lastError && !finalText)) {
				details.status = "failed";
				report = `Subagent failed: ${lastError || "stopReason error"}${stderr.trim() ? `\n\nstderr:\n${stderr.trim()}` : ""}`;
			} else {
				details.status = "completed";
				report = finalText || "(subagent produced no text output)";
			}
			details.error = details.status === "completed" ? undefined : report;

			const initial = truncateHead(report);
			if (initial.truncated) {
				const body = truncateHead(report, { maxBytes: DEFAULT_MAX_BYTES - 1024, maxLines: DEFAULT_MAX_LINES - 2 });
				report = `${body.content}\n\n[Output truncated to ${Math.round(DEFAULT_MAX_BYTES / 1024)} KB — ask the subagent to write large artifacts to a file and return its path.]`;
			}

			return {
				content: [{ type: "text", text: report }],
				details: { ...details, isError: details.status !== "completed" },
				isError: details.status !== "completed",
				usage,
			};
		},

		renderCall(args, theme) {
			// Show the full prompt (Text wraps it to the session width); never slice it off.
			const fullTask = args.task ? sanitize(args.task).trim() : "...";
			let text = theme.fg("toolTitle", theme.bold("subagent")) + "\n" + theme.fg("toolOutput", fullTask);
			const meta = [
				args.model ? `model: ${sanitize(String(args.model))}` : undefined,
				Array.isArray(args.tools) ? `tools: ${sanitize(args.tools.join(", "))}` : undefined,
			].filter(Boolean);
			if (meta.length) text += `\n${theme.fg("muted", meta.join("  ·  "))}`;
			return new Text(text, 0, 0);
		},

		renderResult(result, { expanded }, theme) {
			const d = result.details as SubagentDetails | undefined;
			const rawText = (Array.isArray(result.content) ? result.content : [])
				.filter((c): c is { type: "text"; text: string } => c.type === "text")
				.map((c) => c.text)
				.join("\n")
				.trim();
			if (!d) return new Text(rawText || "(no output)", 0, 0);

			const cleanLog = (Array.isArray(d.toolLog) ? d.toolLog : []).filter((x): x is string => typeof x === "string");
			const makeHeader = () => {
				const icon =
					d.status === "running"
						? theme.fg("warning", "⏳")
						: d.status === "completed"
							? theme.fg("success", "✓")
							: theme.fg("error", "✗");
				return (
					`${icon} ${theme.fg("toolTitle", theme.bold("subagent"))}` +
					theme.fg("muted", ` ${d.status}${d.model ? ` · ${d.model}` : ""}`)
				);
			};
			const header = makeHeader();

			if (expanded) {
				const container = new Container();
				container.addChild(new Text(header, 0, 0));
				if (cleanLog.length > 0) {
					container.addChild(new Spacer(1));
					for (const raw of cleanLog) {
						container.addChild(new Text(theme.fg("muted", `→ ${normalizeToolLine(raw)}`), 0, 0));
					}
				}
				if (rawText && d.status !== "running") {
					container.addChild(new Spacer(1));
					if (d.status === "completed") {
						container.addChild(new Markdown(rawText, 0, 0, getMarkdownTheme()));
					} else {
						container.addChild(new Text(theme.fg("error", sanitize(rawText)), 0, 0));
					}
				}
				container.addChild(new Spacer(1));
				container.addChild(new Text(theme.fg("dim", formatUsage(d)), 0, 0));
				return container;
			}

			// Collapsed card budget: at most 12 visual rows for the tool log (11 + a hint row
			// when overflowing). Error and usage footer stay pinned below the log.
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
					for (const raw of cleanLog) {
						for (const r of formatActivityRows(normalizeToolLine(raw), w - 2)) {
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
