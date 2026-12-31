import { existsSync } from "node:fs";
import { getMarkdownTheme } from "@earendil-works/pi-coding-agent";
import { Container, Markdown, Spacer, Text, visibleWidth } from "@earendil-works/pi-tui";
import { formatUsage, getInnerCalls, getToolRecords, stringifyInlineArg } from "../records.ts";
import { formatDurationMs, hashString, sanitize, shortenHome, truncateArgString } from "../text.ts";
import type { SubagentDetails, ToolCallRecord } from "../types.ts";
import { HangingText, makeStatusHeader, toolStatusPrefix } from "./shared.ts";

export function buildExpandedRowBody(r: ToolCallRecord, theme: any): string {
	const name = sanitize(String(r.name ?? ""));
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

	if (name === "bash") {
		const cmd = typeof args.command === "string" ? sanitize(args.command).trim() : sanitize(r.summary.replace(/^\$ /, ""));
		const timeout = typeof args.timeout === "number" ? theme.fg("dim", ` (timeout ${args.timeout}s)`) : "";
		return `${theme.fg("toolOutput", `$ ${cmd}`)}${timeout}${statusNote}${dur}`;
	}
	if (name === "read") {
		const p = typeof args.path === "string" ? sanitize(args.path) : sanitize(r.summary.replace(/^read /, ""));
		let range = "";
		if (typeof args.offset === "number" || typeof args.limit === "number") {
			const start = typeof args.offset === "number" ? args.offset : 1;
			range = typeof args.limit === "number" ? `:${start}-${start + args.limit - 1}` : `:${start}`;
		}
		return `${verb("read")} ${theme.fg("toolOutput", shortenHome(p))}${range ? theme.fg("muted", range) : ""}${statusNote}${dur}`;
	}
	if (name === "grep") {
		if (typeof args.pattern === "string") {
			const glob = typeof args.glob === "string" && args.glob ? theme.fg("muted", ` (${sanitize(args.glob)})`) : "";
			const limit = typeof args.limit === "number" ? theme.fg("muted", ` limit ${args.limit}`) : "";
			return `${verb("grep")} ${theme.fg("accent", `/${sanitize(args.pattern)}/`)}${theme.fg("muted", ` in ${shortenHome(typeof args.path === "string" ? sanitize(args.path) : ".")}`)}${glob}${limit}${statusNote}${dur}`;
		}
		return `${theme.fg("toolOutput", sanitize(r.summary))}${statusNote}${dur}`;
	}
	if (name === "find") {
		if (typeof args.pattern === "string") {
			const limit = typeof args.limit === "number" ? theme.fg("muted", ` (limit ${args.limit})`) : "";
			return `${verb("find")} ${theme.fg("toolOutput", sanitize(args.pattern))}${theme.fg("muted", ` in ${shortenHome(typeof args.path === "string" ? sanitize(args.path) : ".")}`)}${limit}${statusNote}${dur}`;
		}
		return `${theme.fg("toolOutput", sanitize(r.summary))}${statusNote}${dur}`;
	}
	if (name === "ls") {
		const limit = typeof args.limit === "number" ? theme.fg("muted", ` (limit ${args.limit})`) : "";
		return `${verb("ls")} ${theme.fg("toolOutput", shortenHome(typeof args.path === "string" ? sanitize(args.path) : "."))}${limit}${statusNote}${dur}`;
	}
	if (name === "edit" || name === "write") {
		const p = typeof args.path === "string" ? sanitize(args.path) : sanitize(r.summary.slice(name.length).trim());
		const note = r.detailNote ? theme.fg("muted", ` (${sanitize(r.detailNote)})`) : "";
		return `${verb(name)} ${theme.fg("toolOutput", shortenHome(p))}${note}${statusNote}${dur}`;
	}
	if (name === "codemode") {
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
	let header = `${verb(name)}${statusNote}${dur}`;
	const entries = Object.entries(args).filter(([, v]) => v !== undefined).slice(0, 16);
	if (entries.length > 0) {
		for (const [k, v] of entries) {
			header += `\n${theme.fg("muted", `${sanitize(k)}: ${stringifyInlineArg(v)}`)}`;
		}
	} else if (sanitize(r.summary) !== name) {
		header += ` ${theme.fg("toolOutput", sanitize(r.summary).slice(name.length).trim())}`;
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

export function renderExpandedResult(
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
		d.cacheRead ?? 0,
		d.cacheWrite ?? 0,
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
		d.toolCount ?? 0,
		d.toolInnerCount ?? 0,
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

	for (let index = 0; index < records.length; index++) {
		const r = records[index];
		const topPrefix = toolStatusPrefix(r, theme);
		const topRest = topPrefix ? " ".repeat(visibleWidth(topPrefix)) : "  ";
		const row = getRow(`call:${r.id}:${index}`);
		row.setContent(buildExpandedRowBody(r, theme), topPrefix, topRest);
		children.push(row);

		if (r.name === "codemode" && typeof r.script === "string") {
			const scriptKey = `script:${r.id}:${index}`;
			activeScriptIds.add(scriptKey);
			let scriptMd = cache.scriptCache.get(scriptKey);
			if (!scriptMd) {
				scriptMd = new Markdown("", 2, 0, mdTheme);
				cache.scriptCache.set(scriptKey, scriptMd);
			}
			const fenced = codemodeScriptFence(sanitize(r.script));
			if (scriptMd.text !== fenced) scriptMd.setText(fenced);
			children.push(scriptMd);
			if ((r.scriptTruncatedBytes ?? 0) > 0) {
				const noteRow = getRow(`script-note:${r.id}:${index}`);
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
			const innerRow = getRow(`inner:${r.id}:${i}:${inner.id || i}`);
			innerRow.setContent(buildExpandedRowBody(inner, theme), firstPrefix, restPrefix);
			children.push(innerRow);
		}
		if ((r.omittedInnerCalls ?? 0) > 0) {
			const omittedInner = getRow(`inner-omitted:${r.id}:${index}`);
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
		if (stderrRaw) {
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
