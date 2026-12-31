import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, statSync, unlinkSync, writeFileSync, utimesSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { initTheme } from "@earendil-works/pi-coding-agent";
import { visibleWidth } from "@earendil-works/pi-tui";
import subagentExtension from "../../extensions/subagent/index.ts";
import { formatActivityRows } from "../../extensions/subagent/activity.ts";
import { runSubagent, type ActiveRunHandle } from "../../extensions/subagent/runner.ts";
import { ToolTracker } from "../../extensions/subagent/tracker.ts";
import { ProtocolReducer } from "../../extensions/subagent/protocol.ts";
import { formatUsage } from "../../extensions/subagent/records.ts";
import { cleanupStaleReportFiles } from "../../extensions/subagent/process.ts";
import { REPORT_TMP_PREFIX } from "../../extensions/subagent/config.ts";
import type { SubagentDetails } from "../../extensions/subagent/types.ts";

const here = __dirname;
const fixturePath = path.join(here, "fixtures", "fake-pi-child.mjs");
const golden = JSON.parse(readFileSync(path.join(here, "render-golden.json"), "utf8"));
const nodePath = execFileSync("which", ["node"], { encoding: "utf8" }).trim();
const repoRoot = path.resolve(here, "..", "..");

type ScenarioOverrides = {
	params?: Record<string, any>;
	signal?: AbortSignal;
	onUpdate?: (u: any) => void;
	timings?: Record<string, number>;
	invocation?: (args: string[]) => { command: string; args: string[] };
	activeRuns?: Set<ActiveRunHandle>;
	appendUsage?: (record: any) => void;
};

function runScenario(scenario: string, overrides: ScenarioOverrides = {}) {
	return runSubagent({
		params: { task: `scenario:${scenario}`, ...overrides.params },
		signal: overrides.signal,
		onUpdate: overrides.onUpdate,
		ctx: { cwd: repoRoot, isProjectTrusted: () => false },
		host: {
			getActiveTools: () => ["bash", "read", "codemode"],
			getAllTools: () => [
				{ name: "bash" },
				{ name: "read" },
				{ name: "codemode", exposure: "codemode" },
			],
			...(overrides.appendUsage ? { appendUsage: overrides.appendUsage } : {}),
		},
		activeRuns: overrides.activeRuns ?? new Set(),
		deps: {
			invocation: overrides.invocation ?? (() => ({ command: nodePath, args: [fixturePath] })),
			timings: { updateMs: 20, drainMs: 300, killMs: 500, ...overrides.timings },
		},
	});
}

function makeTheme() {
	const roles: Record<string, number> = {};
	let nextColor = 31;
	const paint = (role: string, s: string) => {
		if (!roles[role]) roles[role] = nextColor++;
		return `\x1b[38;5;${roles[role]}m${s}\x1b[39m`;
	};
	return {
		fg: paint,
		bold: (s: string) => `\x1b[1m${s}\x1b[22m`,
		italic: (s: string) => `\x1b[3m${s}\x1b[23m`,
		underline: (s: string) => `\x1b[4m${s}\x1b[24m`,
	};
}

function loadTool() {
	let tool: any;
	const handlers: Record<string, () => void> = {};
	const pi: any = {
		on(name: string, fn: () => void) {
			handlers[name] = fn;
		},
		registerTool(t: any) {
			tool = t;
		},
		getActiveTools: () => ["read", "bash", "codemode"],
		getAllTools: () => [{ name: "read" }, { name: "bash" }, { name: "codemode", exposure: "codemode" }],
	};
	subagentExtension(pi);
	assert.ok(tool && handlers.session_shutdown && handlers.session_start);
	assert.equal(tool.exposure, "model-only", "subagent is model-only: never callable from codemode");
	assert.ok(!tool.description.includes("codemode Promise.all"));
	return { tool, handlers };
}

const tests: Array<[string, () => void | Promise<void>]> = [];
const test = (name: string, fn: () => void | Promise<void>) => tests.push([name, fn]);

test("renderers match 32 baseline golden cases and reuse components", () => {
	const theme = makeTheme();
	const { tool } = loadTool();
	const fixtures: any[] = [
		{
			status: "running",
			model: "p/m",
			turns: 1,
			input: 10,
			output: 4,
			cost: 0.001,
			durationMs: 1234,
			reportText: "partial",
			toolCalls: [
				{ id: "b1", name: "bash", summary: "$ git status --short && git diff --stat", rawArgs: { command: "git status --short && git diff --stat" }, status: "done", durationMs: 90 },
				{ id: "cm1", name: "codemode", summary: "codemode: const r = await tools.read(…) ", script: "const r = await tools.read({ path: 'x' });\nreturn r;", status: "running", innerCalls: [
					{ id: "cm1/1", name: "read", summary: "read /home/pmalla/Work/a/b/c/d/file.ts", rawArgs: { path: "/home/pmalla/Work/a/b/c/d/file.ts", offset: 2, limit: 5 }, status: "done", durationMs: 12 },
					{ id: "cm1/2", name: "bash", summary: "$ npm test", status: "running" },
				], innerToolCount: 2 },
			],
		},
		{
			status: "failed", model: "p/m", thinking: "high", cwd: "/tmp/proj", toolsOverride: ["read"], turns: 2, input: 100, output: 20, cost: 0.02, durationMs: 5000, exitCode: 1, error: "Subagent failed (exited with code 1).", stderrTail: "oops\nbad", reportText: "", reportTruncated: true, omittedToolCalls: 4,
			toolCalls: Array.from({ length: 5 }, (_, i) => ({ id: `t${i}`, name: i % 2 ? "grep" : "read", summary: `read /p/${i}.ts`, rawArgs: { pattern: "foo", path: `/p/${i}.ts` }, status: i === 4 ? "cancelled" : "error", error: "boom", durationMs: 20 })),
		},
		{ status: "completed", turns: 0, toolLog: ["$ ls -la", 'codemode {"code":"const x = 1; return x"}', "read /a"], input: 1, output: 2, durationMs: 20, reportText: "# Done\n\nSome **report** with `code`.", reportTruncated: false },
		{},
	];
	let renderIndex = 0;
	let callIndex = 0;
	for (const args of [{ task: "Hello\nworld", model: "m", tools: ["read", "bash"] }, {}]) {
		assert.deepEqual(tool.renderCall(args, theme, {}).render(80), golden.calls[callIndex++]);
	}
	assert.equal(callIndex, golden.calls.length);
	for (const [i, d] of fixtures.entries()) {
		for (const expanded of [false, true]) {
			for (const width of [20, 40, 80, 120]) {
				const context: any = { isPartial: d.status === "running", keyHint: (_k: string, l: string) => `Ctrl+O ${l}` };
				const comp = tool.renderResult({ content: [{ type: "text", text: "fallback report" }], details: d }, { expanded, isPartial: d.status === "running" }, theme, context);
				const lines1 = comp.render(width);
				context.lastComponent = comp;
				const comp2 = tool.renderResult({ content: [{ type: "text", text: "fallback report" }], details: structuredClone(d) }, { expanded, isPartial: d.status === "running" }, theme, context);
				assert.equal(comp2, comp, "component identity reused");
				assert.deepEqual(lines1, golden.renders[renderIndex++].lines1, `golden fixture ${i} ${expanded} ${width}`);
			}
		}
	}
	assert.equal(renderIndex, golden.renders.length);
});

test("renderers survive hostile persisted fields, duplicate IDs, narrow widths and counter changes", () => {
	const theme = makeTheme();
	const { tool } = loadTool();
	const d: any = {
		status: "failed", turns: 1, input: 1, output: 1, omittedToolCalls: 2, toolCount: 10, toolInnerCount: 4,
		reportText: "# Report\n\n\x1b[0munsafe",
		toolCalls: [
			{ id: "same", name: "codemode", summary: "codemode one", script: "const A = 1;", status: "done" },
			{ id: "same", name: "codemode", summary: "codemode two", script: "const B = 2;", status: "done" },
			{ id: "", name: "\x1b[31mread", summary: "weird", status: "error", error: "bad" },
		],
	};
	for (const expanded of [false, true]) {
		const context: any = { keyHint: () => "Ctrl+O" };
		let prev: any;
		for (const width of expanded ? [5, 8, 12, 20, 40, 80, 120] : [1, 2, 3, 5, 12, 20, 40, 80, 120]) {
			prev = tool.renderResult({ content: [{ type: "text", text: "fallback" }], details: d }, { expanded }, theme, { ...context, lastComponent: prev });
			for (const line of prev.render(width)) {
				assert.ok(visibleWidth(line) <= width, `width ${visibleWidth(line)} <= ${width}`);
			}
		}
		if (expanded) {
			const text = prev.render(120).join("\n").replace(/\x1b\[[0-?]*[ -\/]*[@-~]/g, "");
			assert.ok(text.includes("const A = 1") && text.includes("const B = 2"), text);
			const rawRendered = prev.render(120).join("\n");
			assert.ok(!rawRendered.includes("\x1b[31m"), "input CSI 31 escape stripped, not theme color");
			assert.ok(!rawRendered.includes("\x1b]"), "input OSC escape stripped");
		}
	}

	const hostileStatus: any = { status: "run\x1b[31ming", turns: 0, toolCalls: [] };
	const hs = tool.renderResult({ content: [] , details: hostileStatus }, { expanded: false }, theme, {}).render(80).join("\n");
	assert.ok(!hs.includes("\x1b[31m"), "status ANSI escape sanitized");

	// toolCount signature sensitivity
	const base: any = { status: "completed", turns: 0, omittedToolCalls: 3, toolCount: 5, toolInnerCount: 2, toolCalls: [] };
	const ctx: any = { keyHint: () => "Ctrl+O" };
	const c1 = tool.renderResult({ content: [], details: base }, { expanded: true }, theme, ctx);
	ctx.lastComponent = c1;
	base.toolCount = 99;
	const c2 = tool.renderResult({ content: [], details: base }, { expanded: true }, theme, ctx);
	assert.ok(c2.render(120).join("\n").includes("99 tool calls"), c2.render(120).join("\n"));
	assert.ok(tool.renderCall(undefined, theme, {}).render(80).length > 0);
});

test("activity funnel respects column budgets from width 1 to 120", () => {
	const samples = [
		"$ cat a | grep b | awk '{print $1}' | head -20",
		"read /home/pmalla/Work/a/b/c/d/e/f/日本語/🚀/file-name.ts",
		"codemode " + "x".repeat(200),
		"a".repeat(80) + " --path=/a/b/c/d/e/file.ts",
	];
	for (const s of samples) {
		for (let w = 1; w <= 120; w++) {
			for (const r of formatActivityRows(s, w)) {
				const marker = r.spliced ? (r.tail ? " … " : " …") : "";
				const total = visibleWidth(`${r.indent}${r.head}${marker}${r.tail ?? ""}`);
				assert.ok(total <= w, `entry width ${total} <= ${w}`);
				assert.ok(!r.head.includes("\n"));
			}
		}
	}
});

test("ToolTracker settles synthesized models.* calls, correlates placeholders without duplicates, and caps storage", () => {
	const details: SubagentDetails = { status: "running", turns: 0, input: 0, output: 0, cost: 0, contextTokens: 0, durationMs: 0 };
	const tracker = new ToolTracker(details);
	tracker.handleEvent({ type: "tool_execution_start", toolCallId: "cm", toolName: "codemode", args: { code: "x" } });
	tracker.handleEvent({ type: "tool_execution_start", toolCallId: "cm-read", toolName: "read", parentToolCallId: "cm", args: { path: "r.ts" } });
	tracker.handleEvent({ type: "tool_execution_start", toolCallId: "cm-bash", toolName: "bash", parentToolCallId: "cm", args: { command: "ls" } });
	tracker.handleEvent({ type: "tool_execution_update", toolCallId: "cm", partialResult: { details: { calls: [{ id: "cm/?", name: "grep", status: "running" }] } } });
	tracker.handleEvent({ type: "tool_execution_update", toolCallId: "cm", partialResult: { details: { calls: [
		{ id: "cm-bash", name: "bash", status: "running" },
		{ id: "cm-read", name: "read", status: "ok" },
		{ id: "cm-read", name: "read", status: "ok" },
		{ id: "cm/m", name: "models.classify", status: "running" },
	] } } });
	tracker.handleEvent({ type: "tool_execution_end", toolCallId: "cm", toolName: "codemode", isError: false, result: { details: { calls: [
		{ id: "cm-bash", name: "bash", status: "ok", durationMs: 11 },
		{ id: "cm-read", name: "read", status: "ok" },
		{ id: "cm/m", name: "models.classify", status: "ok", durationMs: 22 },
		{ id: "cm/left", name: "bash", status: "running" },
	] } } });
	tracker.snapshot("completed");
	const storedCm = details.toolCalls![0];
	const inner = storedCm.innerCalls!;
	assert.equal(inner.length, 4, "4 snapshot entries, duplicate id emitted once and unmatched placeholder replaced");
	assert.ok(inner.every((c) => c.status !== "running"));
	assert.equal(inner.find((c) => c.name === "models.classify")?.status, "done");
	assert.equal(storedCm.innerToolCount, 3, "models.* excluded from real inner tool count");

	const manyDetails: SubagentDetails = { ...details, toolCalls: [] };
	const capTracker = new ToolTracker(manyDetails);
	capTracker.handleEvent({ type: "tool_execution_start", toolCallId: "capcm", toolName: "codemode", args: { code: "" } });
	for (let i = 0; i < 260; i++) {
		capTracker.handleEvent({ type: "tool_execution_start", toolCallId: `capcm/${i}`, parentToolCallId: "capcm", toolName: "bash", args: { command: `echo ${i}` } });
		capTracker.handleEvent({ type: "tool_execution_end", toolCallId: `capcm/${i}`, isError: false });
	}
	for (let i = 0; i < 505; i++) {
		capTracker.handleEvent({ type: "tool_execution_start", toolCallId: `top${i}`, toolName: "read", args: { path: `${i}` } });
	}
	capTracker.snapshot("completed");
	assert.equal(manyDetails.toolCalls!.length, 500);
	assert.equal(manyDetails.omittedToolCalls, 6); // 506 top-level records including codemode wrapper
	assert.equal(manyDetails.toolCalls!.find((r) => r.name === "codemode")!.innerCalls!.length, 256);
});

test("Option A accounting: assistant usage via appendUsage per model, toolResult usage on result (no double count)", async () => {
	const activeRuns = new Set<ActiveRunHandle>();
	const usageCalls: any[] = [];
	const result = await runScenario("complete", { activeRuns, appendUsage: (r) => usageCalls.push(r) });
	assert.equal(result.details.status, "completed");
	assert.equal(result.isError, false);
	assert.equal(result.content[0].text, "TRAILING REPORT WITHOUT LF");
	assert.equal(result.details.reportText, "TRAILING REPORT WITHOUT LF");
	assert.equal(result.details.model, "fake/model-x");
	// 3 assistant messages (10 input each) + one nested toolResult (40 input).
	assert.equal(result.details.input, 70);
	assert.equal(result.details.turns, 3);

	// Assistant usage grouped into 2 model buckets using responseModel, recorded once each.
	assert.equal(usageCalls.length, 2);
	const byModel = new Map(usageCalls.map((r) => [`${r.provider}/${r.model}`, r.usage]));
	assert.equal(byModel.get("fake/model-a-actual")?.input, 10);
	assert.equal(byModel.get("fake/model-x-actual")?.input, 20);
	assert.ok(usageCalls.every((r) => r.kind === "subagent" && r.note === "scenario:complete"));

	// Only nested toolResult usage (40 input) is on the tool result -> pi's native Tools/summaries bucket.
	assert.ok(result.usage, "nested tool usage is carried on result.usage");
	assert.equal(result.usage!.input, 40);
	assert.equal(result.usage!.output, 6);

	// Cross-check exact parent session totals: UsageEntry sum + toolResult usage == child details totals.
	const appendedInput = usageCalls.reduce((sum, r) => sum + r.usage.input, 0);
	const appendedCost = usageCalls.reduce((sum, r) => sum + r.usage.cost.total, 0);
	assert.equal(appendedInput + result.usage!.input, result.details.input);
	assert.ok(Math.abs(appendedCost + result.usage!.cost.total - result.details.cost) < 1e-9);
	assert.equal(activeRuns.size, 0);
});

test("runner merges final codemode snapshots and leaves no running spinners", async () => {
	const result = await runScenario("codemode");
	assert.equal(result.details.status, "completed");
	const cm = result.details.toolCalls!.find((r) => r.name === "codemode")!;
	assert.equal(cm.status, "done");
	assert.ok(cm.innerCalls!.every((r) => r.status !== "running"));
	assert.equal(cm.innerCalls!.find((r) => r.name === "models.classify")?.status, "done");
});

test("runner flushes UTF-8 stderr and uses final empty error message rather than stale preamble", async () => {
	const result = await runScenario("utf8-fail");
	assert.equal(result.details.status, "failed");
	assert.equal(result.details.reportText, "");
	assert.ok(!result.details.stderrTail!.includes("\uFFFD"), result.details.stderrTail);
	assert.ok(result.details.stderrTail!.includes("🚀 failure"));
	assert.ok(result.content[0].text.includes("provider exploded"));
});

test("abort is bounded even when child ignores SIGTERM and handles reentrant abort in onUpdate", async () => {
	const controller = new AbortController();
	let abortSent = false;
	const activeRuns = new Set<ActiveRunHandle>();
	const statuses: string[] = [];
	const started = Date.now();
	const result = await runScenario("abort-ignore", {
		signal: controller.signal,
		activeRuns,
		timings: { killMs: 250, updateMs: 20 },
		onUpdate: (u) => {
			statuses.push(u.details.status);
			if (!abortSent) {
				abortSent = true;
				controller.abort();
			}
		},
	});
	const elapsed = Date.now() - started;
	assert.equal(result.details.status, "aborted");
	assert.equal(activeRuns.size, 0);
	assert.ok(elapsed < 2_000, `bounded abort took ${elapsed}ms`);
	assert.ok(statuses.includes("aborted"));
	const afterCount = statuses.length;
	await new Promise((r) => setTimeout(r, 100));
	assert.equal(statuses.length, afterCount, "no updates after settlement");

});

test("late abort after child exit during stdout drain is ignored", async () => {
	const controller = new AbortController();
	let timer: ReturnType<typeof setTimeout> | undefined;
	const started = Date.now();
	const result = await runScenario("late-abort", {
		signal: controller.signal,
		timings: { drainMs: 900, killMs: 400 },
		onUpdate: (u) => {
			if (u.details.reportText === "DONE BEFORE EXIT" && !timer) {
				timer = setTimeout(() => controller.abort(), 250);
			}
		},
	});
	if (timer) clearTimeout(timer);
	assert.equal(result.details.status, "completed");
	assert.equal(result.content[0].text, "DONE BEFORE EXIT");
	assert.ok(Date.now() - started < 1_400, "drain timeout resolved before grandchild closed stdout");
});

test("already-aborted signal never spawns; synchronous spawn throw produces structured failure", async () => {
	const pre = new AbortController();
	pre.abort();
	const result = await runScenario("anything", {
		signal: pre.signal,
		invocation: () => {
			throw new Error("MUST NOT BE CALLED");
		},
	});
	assert.equal(result.details.status, "aborted");
	assert.equal(result.isError, true);

	const failed = await runScenario("anything", {
		invocation: () => ({ command: "bad\0command", args: [] }),
	});
	assert.equal(failed.details.status, "failed");
	assert.ok(failed.details.error!.startsWith("Subagent failed ("));
});

test("shutdown requests abort, suppresses further onUpdate, and empties active registry", async () => {
	const activeRuns = new Set<ActiveRunHandle>();
	let updates = 0;
	const result = await runScenario("abort-ignore", {
		activeRuns,
		timings: { killMs: 200 },
		onUpdate: () => {
			updates++;
			for (const handle of [...activeRuns]) handle.shutdown();
		},
	});
	assert.equal(result.details.status, "aborted");
	assert.equal(activeRuns.size, 0);
	const count = updates;
	await new Promise((r) => setTimeout(r, 100));
	assert.equal(updates, count);
});

test("truncated reports and failed large outputs persist mode 0600 and reference saved path", async () => {
	const paths: string[] = [];
	try {
		const ok = await runScenario("big-report");
		assert.equal(ok.details.reportTruncated, true);
		assert.ok(ok.details.fullReportPath && existsSync(ok.details.fullReportPath));
		paths.push(ok.details.fullReportPath!);
		assert.equal(statSync(ok.details.fullReportPath!).mode & 0o777, 0o600);
		assert.equal(readFileSync(ok.details.fullReportPath!, "utf8"), "R".repeat(65_000));
		assert.ok(ok.content[0].text.includes(ok.details.fullReportPath));

		const failed = await runScenario("big-error");
		assert.equal(failed.details.status, "failed");
		assert.equal(failed.details.reportTruncated, true);
		assert.ok(failed.details.fullReportPath && existsSync(failed.details.fullReportPath));
		paths.push(failed.details.fullReportPath!);
		assert.ok(failed.content[0].text.includes(failed.details.fullReportPath));
		assert.ok(readFileSync(failed.details.fullReportPath!, "utf8").includes("R".repeat(65_000)));
	} finally {
		for (const p of paths) {
			try {
				unlinkSync(p);
			} catch {
				/* ignore */
			}
		}
	}
});

test("child-reported abort is distinguished from parent abort and settles cleanly", async () => {
	const result = await runScenario("child-aborted");
	assert.equal(result.details.status, "aborted");
	assert.equal(result.details.error, "user stopped child");
	assert.equal(result.details.exitCode, 0);
});


test("tracker backfills snapshot error for ended calls and settles final-only running pseudo-calls", () => {
	const details: SubagentDetails = { status: "running", turns: 0, input: 0, output: 0, cost: 0, contextTokens: 0, durationMs: 0 };
	const tracker = new ToolTracker(details);
	tracker.handleEvent({ type: "tool_execution_start", toolCallId: "cm", toolName: "codemode", args: { code: "x" } });
	tracker.handleEvent({ type: "tool_execution_start", toolCallId: "cm/1", parentToolCallId: "cm", toolName: "bash", args: { command: "bad" } });
	tracker.handleEvent({ type: "tool_execution_end", toolCallId: "cm/1", isError: true, result: { content: [] }, durationMs: 9 });
	tracker.handleEvent({ type: "tool_execution_end", toolCallId: "cm", isError: false, result: { details: { calls: [
		{ id: "cm/1", name: "bash", status: "error", error: "snapshot backfill", durationMs: 999 },
		{ id: "cm/pseudo", name: "models.generateImages", status: "running" },
	] } } });
	tracker.snapshot("failed");
	const inner = details.toolCalls![0].innerCalls!;
	const bash = inner.find((r) => r.name === "bash")!;
	assert.equal(bash.status, "error", "real end status wins");
	assert.equal(bash.durationMs, 9, "real end duration wins");
	assert.equal(bash.error, "snapshot backfill", "snapshot error text backfills");
	assert.ok(inner.every((r) => r.status !== "running"));
});

test("ProtocolReducer treats agent_settled false as authoritative over an earlier aborted message", () => {
	const details: SubagentDetails = { status: "running", turns: 0, input: 0, output: 0, cost: 0, contextTokens: 0, durationMs: 0 };
	const protocol = new ProtocolReducer(details);
	protocol.handleLine(JSON.stringify({ type: "message_end", message: { role: "assistant", content: [{ type: "text", text: "partial" }], stopReason: "aborted", usage: {} } }));
	assert.equal(protocol.childAborted, true);
	protocol.handleLine(JSON.stringify({ type: "agent_settled", aborted: false }));
	assert.equal(protocol.childAborted, false);
	assert.equal(protocol.handleLine("not json"), "none");
});

test("runner handles async spawn ENOENT, throwing invocation callback and signal-terminated child", async () => {
	const activeRuns = new Set<ActiveRunHandle>();
	const enoent = await runScenario("x", {
		activeRuns,
		invocation: () => ({ command: path.join(repoRoot, "definitely-missing-pi-binary-xyz"), args: [] }),
	});
	assert.equal(enoent.details.status, "failed");
	assert.ok(enoent.details.error!.includes("ENOENT"), enoent.details.error);
	assert.equal(activeRuns.size, 0);

	const throwing = await runScenario("x", {
		invocation: () => {
			throw new Error("invocation resolver exploded");
		},
	});
	assert.equal(throwing.details.status, "failed");
	assert.ok(throwing.details.error!.includes("invocation resolver exploded"));
	assert.equal(throwing.details.reportText, "");

	const signaled = await runScenario("self-signal");
	assert.equal(signaled.details.status, "failed");
	assert.equal(signaled.details.signal, "SIGTERM");
	assert.ok(signaled.content[0].text.includes("terminated by signal SIGTERM"));
});

test("update throttling coalesces tool bursts and concurrent runs stay isolated", async () => {
	const updates: any[] = [];
	const burst = await runScenario("burst-tools", { timings: { updateMs: 60 }, onUpdate: (u) => updates.push(u) });
	assert.equal(burst.details.status, "completed");
	assert.equal(burst.details.toolCalls!.length, 25);
	assert.ok(updates.length < 15, `coalesced ${updates.length} partial updates for 25 tool events`);

	const shared = new Set<ActiveRunHandle>();
	const [a, b, c] = await Promise.all([
		runScenario("complete", { activeRuns: shared }),
		runScenario("utf8-fail", { activeRuns: shared }),
		runScenario("complete", { activeRuns: shared }),
	]);
	assert.deepEqual([a.details.status, b.details.status, c.details.status], ["completed", "failed", "completed"]);
	assert.equal(a.content[0].text, "TRAILING REPORT WITHOUT LF");
	assert.equal(shared.size, 0);
});

test("abort kill timer bounds a live child and cleans the active registry", async () => {
	// CLOSE emitted before EXIT (synthetic EventEmitter child) still kills a live process or cleans up safely.
	const activeRuns = new Set<ActiveRunHandle>();
	const result = await runSubagent({
		params: { task: "scenario:abort-ignore" },
		ctx: { cwd: repoRoot, isProjectTrusted: () => false },
		host: { getActiveTools: () => [], getAllTools: () => [] },
		activeRuns,
		deps: {
			invocation: () => ({ command: nodePath, args: ["-e", "setInterval(() => {}, 1000)"] }),
			timings: { killMs: 200 },
		},
		signal: (() => {
			const c = new AbortController();
			setTimeout(() => c.abort(), 50);
			return c.signal;
		})(),
	});
	assert.equal(result.details.status, "aborted");
	assert.equal(activeRuns.size, 0);
});

test("stale report cleanup removes only files older than 24h", () => {
	const oldPath = path.join(tmpdir(), `${REPORT_TMP_PREFIX}test-old-${process.pid}.md`);
	const newPath = path.join(tmpdir(), `${REPORT_TMP_PREFIX}test-new-${process.pid}.md`);
	writeFileSync(oldPath, "old");
	writeFileSync(newPath, "new");
	const old = new Date(Date.now() - 25 * 60 * 60 * 1000);
	utimesSync(oldPath, old, old);
	try {
		// Subagent child marker skips parent cleanup via the extension hook.
		const { handlers } = loadTool();
		const prev = process.env.PI_SUBAGENT_CHILD;
		process.env.PI_SUBAGENT_CHILD = "1";
		try {
			handlers.session_start();
			assert.ok(existsSync(oldPath));
		} finally {
			if (prev === undefined) delete process.env.PI_SUBAGENT_CHILD;
			else process.env.PI_SUBAGENT_CHILD = prev;
		}
		cleanupStaleReportFiles();
		assert.ok(!existsSync(oldPath));
		assert.ok(existsSync(newPath));
	} finally {
		for (const p of [oldPath, newPath]) if (existsSync(p)) unlinkSync(p);
	}
});


test("Option A fallback returns uncommitted assistant usage plus nested usage exactly once", async () => {
	// Host without appendUsage: everything returns once on result.usage.
	const noAppend = await runScenario("complete");
	assert.ok(noAppend.usage);
	assert.equal(noAppend.usage!.input, 70); // 30 assistant + 40 toolResult

	// Partial failure on second appendUsage bucket: first bucket committed (10 input),
	// uncommitted second bucket (20 input) must fall back to result.usage with nested 40.
	const committed: any[] = [];
	const partial = await runScenario("complete", {
		appendUsage: (r) => {
			if (committed.length >= 1) throw new Error("stale session runtime");
			committed.push(r);
		},
	});
	assert.equal(committed.length, 1);
	assert.equal(committed[0].usage.input, 10);
	assert.equal(partial.usage!.input, 60); // 20 uncommitted assistant + 40 nested
	const totalAccounted = committed.reduce((s, r) => s + r.usage.input, 0) + partial.usage!.input;
	assert.equal(totalAccounted, partial.details.input, "no lost or double-counted input");

	// Partial usage from failed runs is also flushed and never dropped.
	const failUsage: any[] = [];
	const failed = await runScenario("utf8-fail", { appendUsage: (r) => failUsage.push(r) });
	assert.equal(failed.details.status, "failed");
	const failAppended = failUsage.reduce((s, r) => s + r.usage.input, 0) + (failed.usage?.input ?? 0);
	assert.equal(failAppended, failed.details.input);
});

test("usage records and notes coerce hostile values, preserve optional Usage fields, and sanitize notes", async () => {
	const details: SubagentDetails = { status: "running", turns: 0, input: 0, output: 0, cost: 0, contextTokens: 0, durationMs: 0 };
	const protocol = new ProtocolReducer(details);
	protocol.handleLine(JSON.stringify({
		type: "message_end",
		message: {
			role: "assistant", provider: "p", model: "m", responseModel: "actual-m",
			content: [{ type: "text", text: "ok" }], stopReason: "stop",
			usage: { input: "12", output: 3, cacheRead: 4, cacheWrite: 5, cacheWrite1h: 2, reasoning: 1, imageOutput: 7, totalTokens: 24, cost: { input: 0.01, output: 0.02, cacheRead: 0, cacheWrite: 0, total: 0.03, totalFromProvider: true } },
		},
	}));
	// String input is coerced safely (no "012" string concatenation).
	assert.equal(details.input, 12);
	assert.equal(protocol.usageRecords[0].model, "actual-m");
	assert.equal(protocol.usageRecords[0].usage.cacheWrite1h, 2);
	assert.equal(protocol.usageRecords[0].usage.imageOutput, 7);
	assert.equal(protocol.usageRecords[0].usage.cost.totalFromProvider, true);

	// Compaction usage lands in nested tool/compaction usage (Tools/summaries), not assistant model buckets.
	assert.equal(protocol.handleLine(JSON.stringify({
		type: "compaction_end",
		result: { summary: "s", usage: { input: 500, output: 20, cacheRead: 0, cacheWrite: 0, totalTokens: 520, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.1 } } },
	})), "throttled");
	assert.equal(protocol.usageRecords.length, 1);
	assert.equal(protocol.nestedToolUsage()?.input, 500);
	assert.equal(details.input, 512);

	const notes: string[] = [];
	await runScenario("complete", {
		params: { task: "a".repeat(78) + "🚀🚀 tail \x1b[31mred" },
		appendUsage: (r) => notes.push(r.note),
	});
	for (const note of notes) {
		assert.ok(!note.includes("\x1b"), "note ANSI stripped");
		// No unpaired surrogates (would fail UTF-8 re-encoding in strict consumers).
		assert.ok(!/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(note));
	}
});

test("cache footer fields are finite, ordered after cost, and invalidate expanded cache", () => {
	const base: any = {
		status: "completed", turns: 2, toolCalls: [], input: 100, output: 50, cost: 0.1234,
		cacheRead: 1500, cacheWrite: 200, durationMs: 1200, reportText: "ok",
	};
	const footer = formatUsage(base);
	assert.ok(footer.includes("$0.1234"), footer);
	assert.ok(footer.includes("R1500") && footer.includes("W200"), footer);
	assert.ok(footer.indexOf("$0.1234") < footer.indexOf("R1500"), "cost comes before cache counts");
	const infFooter = formatUsage({ ...base, cacheRead: Infinity, cacheWrite: NaN });
	assert.ok(!infFooter.includes("Infinity") && !infFooter.includes("NaN"));

	const theme = makeTheme();
	const { tool } = loadTool();
	const ctx: any = { keyHint: () => "Ctrl+O" };
	const c1 = tool.renderResult({ content: [], details: base }, { expanded: true }, theme, ctx).render(120).join("\n");
	ctx.lastComponent = c1;
	base.cacheRead = 2500;
	const c2 = tool.renderResult({ content: [], details: base }, { expanded: true }, theme, ctx);
	const comp = c2;
	const out2 = (comp === c1 ? comp.render(120) : comp.render(120)).join("\n");
	assert.ok(out2.includes("R2500") && !out2.includes("R1500"), "cacheRead-only change invalidates expanded cache");

	// Narrow width keeps cost visible because cost precedes cache fields.
	const narrow = tool.renderResult({ content: [], details: base }, { expanded: false }, theme, {}).render(45).join("\n");
	assert.ok(narrow.includes("$0.1234"), narrow);
});

test("parallel subagents sharing one appendUsage host do not duplicate records", async () => {
	const sharedCalls: any[] = [];
	const appendUsage = (r: any) => sharedCalls.push(r);
	const [a, b] = await Promise.all([
		runScenario("complete", { appendUsage }),
		runScenario("complete", { appendUsage }),
	]);
	assert.equal(sharedCalls.length, 4); // 2 model buckets per run
	const totalInput =
		sharedCalls.reduce((s, r) => s + r.usage.input, 0) +
		(a.usage?.input ?? 0) +
		(b.usage?.input ?? 0);
	assert.equal(totalInput, 140);
});

export default async function () {
	try {
		initTheme("dark", false);
		let passed = 0;
		const failures: string[] = [];
		for (const [name, fn] of tests) {
			try {
				await fn();
				passed++;
				process.stderr.write(`ok - ${name}\n`);
			} catch (error) {
				failures.push(`${name}: ${error instanceof Error ? error.stack ?? error.message : String(error)}`);
			}
		}
		if (failures.length > 0) {
			process.stderr.write(`\nFAILED (${failures.length}/${tests.length}):\n${failures.join("\n\n")}\n`);
			process.exit(1);
		}
		process.stderr.write(`\nPASS: ${passed} in-pi integration/render tests\n`);
		process.exit(0);
	} catch (error: any) {
		process.stderr.write(`HARNESS CRASH: ${error?.stack ?? error}\n`);
		process.exit(1);
	}
}
