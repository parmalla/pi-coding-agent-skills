import { type ChildProcess, type SpawnOptions, spawn } from "node:child_process";
import { StringDecoder } from "node:string_decoder";
import { truncateHead } from "@earendil-works/pi-coding-agent";
import { ABORT_KILL_TIMEOUT_MS, EXIT_DRAIN_TIMEOUT_MS, UPDATE_THROTTLE_MS } from "./config.ts";
import { finalizeRun, type SubagentToolResult } from "./finalize.ts";
import {
	initialLifecycleState,
	type LifecycleEffect,
	type LifecycleEvent,
	type LifecycleState,
	transitionLifecycle,
} from "./lifecycle.ts";
import { hasUsageActivity, normalizeToolUsage, ProtocolReducer, sumToolUsages } from "./protocol.ts";
import { getPiInvocation, killTree, spawnOrphanWatcher } from "./process.ts";
import { sanitize, sliceWholeChars } from "./text.ts";
import { buildRunPlan } from "./plan.ts";
import type { ProcessOutcome, RunStatus, SubagentDetails, SubagentInput, ToolUsage } from "./types.ts";

export interface ActiveRunHandle {
	shutdown(): void;
}

export interface RunTimings {
	updateMs: number;
	drainMs: number;
	killMs: number;
}

type SpawnProcessFn = (command: string, args: string[], options: SpawnOptions) => ChildProcess;

export interface RunSubagentOptions {
	params: SubagentInput;
	signal?: AbortSignal;
	onUpdate?: (update: { content: Array<{ type: "text"; text: string }>; details: SubagentDetails }) => void;
	ctx: { cwd: string; isProjectTrusted(): boolean };
	host: {
		getActiveTools(): string[];
		getAllTools(): Array<{ name: string; exposure?: string }>;
		appendUsage?(record: {
			kind: string;
			provider: string;
			model: string;
			usage: ToolUsage;
			note?: string;
		}): void;
	};
	/** Per-extension-instance registry of live runs, used for session_shutdown. */
	activeRuns?: Set<ActiveRunHandle>;
	/** Internal/test dependency overrides; production callers omit these. */
	deps?: {
		invocation?: (args: string[]) => { command: string; args: string[] };
		spawnProcess?: SpawnProcessFn;
		timings?: Partial<RunTimings>;
	};
}

function toError(value: unknown): Error {
	return value instanceof Error ? value : new Error(String(value));
}

function usageNote(task: string): string | undefined {
	const oneLine = sanitize(String(task ?? ""))
		.replace(/\s+/g, " ")
		.trim();
	if (!oneLine) return undefined;
	return oneLine.length > 80 ? `${sliceWholeChars(oneLine, 79)}…` : oneLine;
}

export async function runSubagent(options: RunSubagentOptions): Promise<SubagentToolResult> {
	const { params, signal, onUpdate, ctx, host, activeRuns, deps } = options;
	const plan = buildRunPlan({
		params,
		parentCwd: ctx.cwd,
		isProjectTrusted: () => ctx.isProjectTrusted(),
		getActiveTools: () => host.getActiveTools(),
		getAllTools: () => host.getAllTools(),
	});
	const timings: RunTimings = {
		updateMs: deps?.timings?.updateMs ?? UPDATE_THROTTLE_MS,
		drainMs: deps?.timings?.drainMs ?? EXIT_DRAIN_TIMEOUT_MS,
		killMs: deps?.timings?.killMs ?? ABORT_KILL_TIMEOUT_MS,
	};
	const spawnProcess = deps?.spawnProcess ?? (spawn as SpawnProcessFn);

	const details: SubagentDetails = {
		status: "running",
		model: plan.model,
		thinking: plan.thinking,
		cwd: params.cwd ? plan.cwd : undefined,
		toolsOverride: params.tools ? [...params.tools] : undefined,
		turns: 0,
		input: 0,
		output: 0,
		cacheRead: 0,
		cacheWrite: 0,
		cost: 0,
		contextTokens: 0,
		durationMs: 0,
		reportText: "",
	};
	const startedAt = Date.now();
	const protocol = new ProtocolReducer(details);
	let machine: LifecycleState = initialLifecycleState();
	let proc: ChildProcess | undefined;
	let watcher: ChildProcess | undefined;
	let emitTimer: ReturnType<typeof setTimeout> | undefined;
	let drainTimer: ReturnType<typeof setTimeout> | undefined;
	let killTimer: ReturnType<typeof setTimeout> | undefined;
	let lastEmitAt = 0;
	let buffer = "";
	const decoder = new StringDecoder("utf8");
	const stderrDecoder = new StringDecoder("utf8");
	let protocolClosed = false;
	let streamsFlushed = false;
	let cleanedUp = false;
	let suppressUpdates = false;
	let resolved = false;
	let usageFlushed = false;

	/**
	 * Flush assistant usage via appendUsage() (one UsageEntry per provider/model) and
	 * return everything that belongs on the tool result's `usage` field:
	 *   - nested toolResult + compaction usage (pi groups under "Tools/summaries"), plus
	 *   - any assistant usage buckets that could NOT be appended (exact fallback, never double-counted).
	 */
	function flushUsage(): ToolUsage | undefined {
		if (usageFlushed) return undefined;
		usageFlushed = true;
		const note = usageNote(params.task);
		const uncommitted: ToolUsage[] = [];
		for (const record of protocol.assistantUsageBuckets()) {
			if (!host.appendUsage) {
				uncommitted.push(record.usage);
				continue;
			}
			try {
				host.appendUsage({
					kind: "subagent",
					provider: record.provider,
					model: record.model,
					usage: normalizeToolUsage(record.usage),
					...(note ? { note } : {}),
				});
			} catch {
				// Failed appendUsage calls do not commit an entry; return them via result.usage.
				uncommitted.push(record.usage);
			}
		}
		const nested = protocol.nestedToolUsage();
		const combined = sumToolUsages([...(nested ? [nested] : []), ...uncommitted]);
		return hasUsageActivity(combined) ? combined : undefined;
	}

	let resolveCompletion!: (result: SubagentToolResult) => void;
	const completion = new Promise<SubagentToolResult>((resolve) => {
		resolveCompletion = resolve;
	});

	const onAbort = () => dispatch({ type: "ABORT", source: "signal" });
	const handle: ActiveRunHandle = {
		shutdown() {
			suppressUpdates = true;
			if (emitTimer) {
				clearTimeout(emitTimer);
				emitTimer = undefined;
			}
			dispatch({ type: "ABORT", source: "shutdown" });
		},
	};

	function clearTimers(): void {
		if (emitTimer) clearTimeout(emitTimer);
		if (drainTimer) clearTimeout(drainTimer);
		if (killTimer) clearTimeout(killTimer);
		emitTimer = undefined;
		drainTimer = undefined;
		killTimer = undefined;
	}

	function emitNow(projectAborting = false): void {
		if (emitTimer) {
			clearTimeout(emitTimer);
			emitTimer = undefined;
		}
		lastEmitAt = Date.now();
		if (!onUpdate || suppressUpdates || machine.phase === "finalizing" || machine.phase === "settled") return;
		try {
			details.durationMs = Date.now() - startedAt;
			details.reportText = truncateHead(protocol.finalText).content;
			protocol.tracker.snapshot();
			const status: RunStatus = projectAborting ? "aborted" : "running";
			onUpdate({
				content: [
					{
						type: "text",
						text: details.reportText || (projectAborting ? "(aborting...)" : "(running...)"),
					},
				],
				details: { ...details, status },
			});
		} catch {
			// UI consumers must never break subprocess lifecycle or settlement.
		}
	}

	function scheduleUpdate(force = false): void {
		if (!onUpdate || suppressUpdates || (machine.phase !== "spawning" && machine.phase !== "running")) return;
		if (force) {
			emitNow();
			return;
		}
		const elapsed = Date.now() - lastEmitAt;
		if (elapsed >= timings.updateMs) {
			emitNow();
			return;
		}
		if (!emitTimer) {
			emitTimer = setTimeout(() => {
				emitTimer = undefined;
				if (machine.phase === "spawning" || machine.phase === "running") emitNow();
			}, Math.max(1, timings.updateMs - elapsed));
			emitTimer.unref?.();
		}
	}

	function processLine(line: string): void {
		if (protocolClosed) return;
		const hint = protocol.handleLine(line);
		if (hint !== "none") scheduleUpdate(hint === "immediate");
	}

	function flushStreams(): void {
		if (streamsFlushed) return;
		streamsFlushed = true;
		buffer += decoder.end();
		// Process both complete buffered lines and a final non-newline-terminated line BEFORE
		// marking protocolClosed or destroying streams (fixes drain-timeout data loss).
		const lines = buffer.split("\n");
		buffer = "";
		for (const line of lines) processLine(line);
		protocol.appendStderr(stderrDecoder.end());
		protocolClosed = true;
	}

	function onStdoutData(chunk: Buffer | string): void {
		if (protocolClosed || machine.phase === "finalizing" || machine.phase === "settled") return;
		const text = typeof chunk === "string" ? chunk : decoder.write(chunk);
		const parts = (buffer + text).split("\n");
		buffer = parts.pop() ?? "";
		for (const line of parts) processLine(line);
	}

	function onStderrData(chunk: Buffer | string): void {
		if (streamsFlushed) return;
		const text = typeof chunk === "string" ? chunk : stderrDecoder.write(chunk);
		protocol.appendStderr(text);
	}

	function doCleanup(): void {
		if (cleanedUp) return;
		cleanedUp = true;
		clearTimers();
		activeRuns?.delete(handle);
		signal?.removeEventListener("abort", onAbort);
		if (watcher) {
			try {
				watcher.kill();
			} catch {
				/* already gone */
			}
			watcher = undefined;
		}
		try {
			proc?.stdin?.destroy();
		} catch {
			/* ignore */
		}
		try {
			proc?.stdout?.destroy();
			proc?.stderr?.destroy();
		} catch {
			/* ignore */
		}
	}

	function spawnChild(): void {
		try {
			const invocation = deps?.invocation ? deps.invocation(plan.args) : getPiInvocation(plan.args);
			proc = spawnProcess(invocation.command, invocation.args, {
				cwd: plan.cwd,
				shell: false,
				detached: process.platform !== "win32",
				stdio: ["pipe", "pipe", "pipe"],
				env: { ...process.env, PI_SUBAGENT_CHILD: "1" },
			});
		} catch (error) {
			dispatch({ type: "SPAWN_ERROR", error: toError(error) });
			return;
		}

		const child = proc;
		watcher = spawnOrphanWatcher(child);
		child.stdout?.on("data", onStdoutData);
		child.stderr?.on("data", onStderrData);
		child.stdout?.on("error", () => {});
		child.stderr?.on("error", () => {});
		child.stdin?.on("error", () => {}); // ignore EPIPE if child exits early
		child.on("spawn", () => dispatch({ type: "SPAWN_OK" }));
		child.on("error", (error) => dispatch({ type: "SPAWN_ERROR", error: toError(error) }));
		child.on("exit", (code, sig) => dispatch({ type: "EXIT", code, signal: sig }));
		child.on("close", (code, sig) => dispatch({ type: "CLOSE", code, signal: sig }));

		if (signal) {
			if (signal.aborted) dispatch({ type: "ABORT", source: "signal" });
			else signal.addEventListener("abort", onAbort, { once: true });
		}
		try {
			child.stdin?.end(params.task, "utf8");
		} catch {
			/* EPIPE or closed stdin; child exit/error events settle the run */
		}
	}

	function buildFinalResult(): SubagentToolResult {
		details.durationMs = Math.max(0, Date.now() - startedAt);
		const outcome: ProcessOutcome = {
			code: machine.exitCode,
			signal: machine.exitSignal,
			spawnError: machine.spawnError,
		};
		return finalizeRun({
			details,
			tracker: protocol.tracker,
			outcome,
			abortRequested: machine.abortRequested,
			childAborted: protocol.childAborted,
			lastError: protocol.lastError,
			lastStopReason: protocol.lastStopReason,
			finalText: protocol.finalText,
			stderr: protocol.stderr,
		});
	}

	function resolveOnce(result: SubagentToolResult): void {
		if (resolved) return;
		// Latch before external callbacks (appendUsage emits session entry events).
		resolved = true;
		try {
			// Every settlement path is terminal, flushed and cleaned before the caller resumes.
			flushStreams();
			const toolUsage = flushUsage();
			if (toolUsage) result.usage = toolUsage;
		} finally {
			if (machine.phase !== "finalizing") machine = { ...machine, phase: "finalizing" };
			machine = transitionLifecycle(machine, { type: "FINALIZED" }).state;
			eventQueue.length = 0;
			clearTimers();
			doCleanup();
			resolveCompletion(result);
		}
	}

	function executeEffect(effect: LifecycleEffect): void {
		switch (effect) {
			case "spawn":
				spawnChild();
				break;
			case "kill":
				if (proc) killTree(proc, "SIGTERM");
				break;
			case "forceKill":
				if (proc) killTree(proc, "SIGKILL");
				break;
			case "armKillTimer":
				if (killTimer) clearTimeout(killTimer);
				killTimer = setTimeout(() => dispatch({ type: "KILL_TIMEOUT" }), timings.killMs);
				killTimer.unref?.();
				break;
			case "armDrainTimer":
				if (drainTimer) clearTimeout(drainTimer);
				drainTimer = setTimeout(() => dispatch({ type: "DRAIN_TIMEOUT" }), timings.drainMs);
				drainTimer.unref?.();
				break;
			case "clearTimers":
				clearTimers();
				break;
			case "processExited":
				// Process is reaped: stop accepting aborts and remove from shutdown registry now,
				// before any stdout drain grace period completes.
				activeRuns?.delete(handle);
				signal?.removeEventListener("abort", onAbort);
				if (watcher) {
					try {
						watcher.kill();
					} catch {
						/* already gone */
					}
					watcher = undefined;
				}
				break;
			case "flushStreams":
				flushStreams();
				break;
			case "cleanup":
				doCleanup();
				break;
			case "emitAbort":
				emitNow(true);
				break;
			case "finalize":
				resolveOnce(buildFinalResult());
				break;
		}
	}

	let dispatching = false;
	const eventQueue: LifecycleEvent[] = [];
	function dispatch(event: LifecycleEvent): void {
		if (resolved) return;
		eventQueue.push(event);
		if (dispatching) return;
		dispatching = true;
		try {
			while (eventQueue.length > 0 && !resolved) {
				const next = eventQueue.shift()!;
				const transition = transitionLifecycle(machine, next);
				machine = transition.state;
				for (const effect of transition.effects) executeEffect(effect);
			}
		} catch (error) {
			// Last-resort containment: never leave a caller hanging because of an unexpected
			// internal callback failure.
			eventQueue.length = 0;
			const reason = error instanceof Error ? error.message : String(error);
			const message = `Subagent failed (${reason}).`;
			details.status = "failed";
			details.durationMs = Math.max(0, Date.now() - startedAt);
			details.error = message;
			try {
				if (proc) killTree(proc, "SIGKILL");
			} catch {
				/* best effort */
			}
			try {
				protocol.tracker.snapshot("failed");
			} catch {
				/* preserve fallback details */
			}
			resolveOnce({
				content: [{ type: "text", text: message }],
				details: { ...details, isError: true },
				isError: true,
			});
		} finally {
			dispatching = false;
		}
	}

	activeRuns?.add(handle);
	dispatch({ type: "START", preAborted: Boolean(signal?.aborted) });
	return completion;
}
