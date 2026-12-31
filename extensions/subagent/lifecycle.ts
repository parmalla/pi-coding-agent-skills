// Pure, explicit process lifecycle state machine.
// Zero runtime imports: state transitions are testable in isolation.

export type RunPhase = "created" | "spawning" | "running" | "aborting" | "draining" | "finalizing" | "settled";

export type AbortSource = "signal" | "shutdown";

export type LifecycleEvent =
	| { type: "START"; preAborted?: boolean }
	| { type: "SPAWN_OK" }
	| { type: "SPAWN_ERROR"; error: Error }
	| { type: "ABORT"; source: AbortSource }
	| { type: "EXIT"; code: number | null; signal: string | null }
	| { type: "CLOSE"; code: number | null; signal: string | null }
	| { type: "DRAIN_TIMEOUT" }
	| { type: "KILL_TIMEOUT" }
	| { type: "FINALIZED" };

export type LifecycleEffect =
	| "spawn"
	| "kill"
	| "forceKill"
	| "armKillTimer"
	| "armDrainTimer"
	| "clearTimers"
	| "processExited"
	| "flushStreams"
	| "cleanup"
	| "emitAbort"
	| "finalize";

export interface LifecycleState {
	phase: RunPhase;
	abortRequested: boolean;
	abortSource?: AbortSource;
	exitCode: number | null;
	exitSignal: string | null;
	spawnError?: Error;
	killTimedOut: boolean;
}

const FINALIZING_EFFECTS: readonly LifecycleEffect[] = ["clearTimers", "flushStreams", "cleanup", "finalize"];

function finalizingEffects(): LifecycleEffect[] {
	return [...FINALIZING_EFFECTS];
}

export function initialLifecycleState(): LifecycleState {
	return {
		phase: "created",
		abortRequested: false,
		exitCode: null,
		exitSignal: null,
		killTimedOut: false,
	};
}

export function transitionLifecycle(
	state: LifecycleState,
	event: LifecycleEvent,
): { state: LifecycleState; effects: LifecycleEffect[] } {
	switch (event.type) {
		case "START": {
			if (state.phase !== "created") return { state, effects: [] };
			if (event.preAborted) {
				return {
					state: {
						...state,
						phase: "finalizing",
						abortRequested: true,
						abortSource: "signal",
					},
					effects: finalizingEffects(),
				};
			}
			return {
				state: { ...state, phase: "spawning" },
				effects: ["spawn"],
			};
		}

		case "ABORT": {
			if (state.phase === "created") {
				return {
					state: {
						...state,
						phase: "finalizing",
						abortRequested: true,
						abortSource: event.source,
					},
					effects: finalizingEffects(),
				};
			}
			if (state.phase === "spawning" || state.phase === "running") {
				return {
					state: {
						...state,
						phase: "aborting",
						abortRequested: true,
						abortSource: event.source,
					},
					effects: ["kill", "armKillTimer", "emitAbort"],
				};
			}
			return { state, effects: [] };
		}

		case "SPAWN_OK": {
			if (state.phase !== "spawning") return { state, effects: [] };
			return { state: { ...state, phase: "running" }, effects: [] };
		}

		case "SPAWN_ERROR": {
			if (state.phase !== "spawning" && state.phase !== "running" && state.phase !== "aborting") {
				return { state, effects: [] };
			}
			return {
				state: { ...state, phase: "finalizing", spawnError: event.error },
				// If a post-spawn 'error' occurred while the child is still alive, do not orphan it.
				// killTree is a no-op when the child already exited or never had a PID.
				effects: ["kill", ...finalizingEffects()],
			};
		}

		case "EXIT": {
			if (state.phase !== "spawning" && state.phase !== "running" && state.phase !== "aborting") {
				return { state, effects: [] };
			}
			return {
				state: {
					...state,
					phase: "draining",
					exitCode: event.code,
					exitSignal: event.signal,
				},
				effects: ["clearTimers", "processExited", "armDrainTimer"],
			};
		}

		case "CLOSE": {
			if (
				state.phase !== "spawning" &&
				state.phase !== "running" &&
				state.phase !== "aborting" &&
				state.phase !== "draining"
			) {
				return { state, effects: [] };
			}
			const fromLive =
				state.phase === "spawning" || state.phase === "running" || state.phase === "aborting";
			return {
				state: {
					...state,
					phase: "finalizing",
					exitCode: event.code ?? state.exitCode,
					exitSignal: event.signal ?? state.exitSignal,
				},
				// close-without-exit from a live phase must not leave a live child behind.
				// From draining the process already exited, so no kill is attempted.
				effects: fromLive ? ["kill", ...finalizingEffects()] : finalizingEffects(),
			};
		}

		case "DRAIN_TIMEOUT": {
			if (state.phase !== "draining") return { state, effects: [] };
			return { state: { ...state, phase: "finalizing" }, effects: finalizingEffects() };
		}

		case "KILL_TIMEOUT": {
			if (state.phase !== "aborting") return { state, effects: [] };
			return {
				state: {
					...state,
					phase: "finalizing",
					killTimedOut: true,
					exitSignal: state.exitSignal ?? "SIGKILL",
				},
				effects: ["forceKill", ...finalizingEffects()],
			};
		}

		case "FINALIZED": {
			if (state.phase !== "finalizing") return { state, effects: [] };
			return { state: { ...state, phase: "settled" }, effects: [] };
		}

		default:
			return { state, effects: [] };
	}
}
