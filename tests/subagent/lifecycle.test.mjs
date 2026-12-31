import test from "node:test";
import assert from "node:assert/strict";
import { initialLifecycleState, transitionLifecycle } from "../../extensions/subagent/lifecycle.ts";
import { buildRunPlan } from "../../extensions/subagent/plan.ts";

const EVENTS = [
	{ type: "START" },
	{ type: "START", preAborted: true },
	{ type: "SPAWN_OK" },
	{ type: "SPAWN_ERROR", error: new Error("spawn failed") },
	{ type: "ABORT", source: "signal" },
	{ type: "ABORT", source: "shutdown" },
	{ type: "EXIT", code: 0, signal: null },
	{ type: "CLOSE", code: 0, signal: null },
	{ type: "DRAIN_TIMEOUT" },
	{ type: "KILL_TIMEOUT" },
	{ type: "FINALIZED" },
];

function drive(...events) {
	let state = initialLifecycleState();
	for (const event of events) state = transitionLifecycle(state, event).state;
	return state;
}

test("all lifecycle transitions are pure and total over all reachable phases", () => {
	const states = [
		initialLifecycleState(),
		drive({ type: "START" }),
		drive({ type: "START" }, { type: "SPAWN_OK" }),
		drive({ type: "START" }, { type: "ABORT", source: "signal" }),
		drive({ type: "START" }, { type: "EXIT", code: 0, signal: null }),
		drive({ type: "START" }, { type: "CLOSE", code: 0, signal: null }),
		drive({ type: "START" }, { type: "SPAWN_OK" }, { type: "CLOSE", code: 0, signal: null }, { type: "FINALIZED" }),
	];
	for (const state of states) {
		const frozen = Object.freeze({ ...state });
		for (const event of EVENTS) {
			const result = transitionLifecycle(frozen, event);
			assert.ok(result.state && Array.isArray(result.effects));
		}
	}
});

test("pre-aborted START never spawns and settles through finalizing", () => {
	const next = transitionLifecycle(initialLifecycleState(), { type: "START", preAborted: true });
	assert.equal(next.state.phase, "finalizing");
	assert.equal(next.state.abortRequested, true);
	assert.deepEqual(next.effects, ["clearTimers", "flushStreams", "cleanup", "finalize"]);
});

test("abort is latched once and late abort during drain cannot rewrite outcome", () => {
	const running = drive({ type: "START" }, { type: "SPAWN_OK" });
	const aborting = transitionLifecycle(running, { type: "ABORT", source: "signal" });
	assert.equal(aborting.state.phase, "aborting");
	assert.deepEqual(aborting.effects, ["kill", "armKillTimer", "emitAbort"]);
	const duplicate = transitionLifecycle(aborting.state, { type: "ABORT", source: "shutdown" });
	assert.equal(duplicate.state, aborting.state);
	assert.deepEqual(duplicate.effects, []);

	const cleanExit = drive({ type: "START" }, { type: "SPAWN_OK" }, { type: "EXIT", code: 0, signal: null });
	assert.equal(cleanExit.phase, "draining");
	const lateAbort = transitionLifecycle(cleanExit, { type: "ABORT", source: "signal" });
	assert.equal(lateAbort.state, cleanExit);
	assert.equal(lateAbort.state.abortRequested, false);

	const afterAbortExit = drive(
		{ type: "START" },
		{ type: "SPAWN_OK" },
		{ type: "ABORT", source: "signal" },
		{ type: "EXIT", code: null, signal: "SIGTERM" },
	);
	assert.equal(afterAbortExit.phase, "draining");
	assert.equal(afterAbortExit.abortRequested, true);
});

test("terminal states are immutable and kill timeout is bounded to aborting", () => {
	const settled = drive({ type: "START" }, { type: "SPAWN_OK" }, { type: "CLOSE", code: 0, signal: null }, { type: "FINALIZED" });
	assert.equal(settled.phase, "settled");
	for (const event of EVENTS) {
		const next = transitionLifecycle(settled, event);
		assert.equal(next.state, settled);
		assert.deepEqual(next.effects, []);
	}
	const notAborting = transitionLifecycle(drive({ type: "START" }), { type: "KILL_TIMEOUT" });
	assert.deepEqual(notAborting.effects, []);
	const killTimeout = transitionLifecycle(drive({ type: "START" }, { type: "ABORT", source: "signal" }), { type: "KILL_TIMEOUT" });
	assert.equal(killTimeout.state.phase, "finalizing");
	assert.equal(killTimeout.state.exitSignal, "SIGKILL");
	assert.equal(killTimeout.effects[0], "forceKill");
});

test("buildRunPlan preserves tool, MCP, model and trust rules", () => {
	const catalog = {
		getActiveTools: () => ["read", "bash", "subagent"],
		getAllTools: () => [
			{ name: "read" },
			{ name: "bash" },
			{ name: "subagent" },
			{ name: "web", exposure: "deferred" },
			{ name: "hidden" },
		],
	};
	const base = { params: { task: "x" }, parentCwd: "/repo", isProjectTrusted: () => true, ...catalog };
	const plan = buildRunPlan(base);
	assert.ok(plan.tools.includes("read") && plan.tools.includes("web") && plan.tools.includes("codemode"));
	assert.ok(!plan.tools.includes("subagent") && !plan.tools.includes("hidden"));
	assert.ok(plan.args.includes("--approve"));

	const empty = buildRunPlan({ ...base, params: { task: "x", tools: [], cwd: "sub" } });
	assert.ok(empty.args.includes("--no-tools"));
	assert.equal(empty.excludeTools, "subagent,mcp__*");
	assert.equal(empty.cwd, "/repo/sub");
	assert.ok(empty.args.includes("--approve")); // inside trusted /repo
	const outside = buildRunPlan({ ...base, params: { task: "x", cwd: "/other" } });
	assert.ok(!outside.args.includes("--approve"));
	const rich = buildRunPlan({ ...base, params: { task: "x", tools: ["read", "mcp__srv"], model: "p/m", thinking: "high", systemPrompt: "sys" } });
	assert.equal(rich.excludeTools, "subagent");
	assert.ok(rich.args.includes("p/m") && rich.args.includes("high") && rich.args.includes("sys"));
	assert.throws(
		() => buildRunPlan({ ...base, params: { task: "x", tools: ["+read"] } }),
		/subagent `tools` entries must be plain tool names/,
	);
});

test("CLOSE from live phases includes kill while CLOSE after EXIT does not", () => {
	const fromRunning = transitionLifecycle(drive({ type: "START" }, { type: "SPAWN_OK" }), { type: "CLOSE", code: 0, signal: null });
	assert.equal(fromRunning.effects[0], "kill");
	const fromDraining = transitionLifecycle(drive({ type: "START" }, { type: "EXIT", code: 0, signal: null }), { type: "CLOSE", code: 0, signal: null });
	assert.ok(!fromDraining.effects.includes("kill"));
});
