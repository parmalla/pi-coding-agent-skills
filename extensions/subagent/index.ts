/**
 * One-shot subagent tool.
 *
 * Runs a self-contained task in an isolated `pi --mode json -p --no-session` subprocess
 * and returns its final report. Blocking foreground only; parallel fan-out uses native
 * parallel tool calls. `exposure: "model-only"` keeps subagent calls out of codemode.
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { SubagentParams } from "./params.ts";
import { cleanupStaleReportFiles } from "./process.ts";
import { renderSubagentCall, renderSubagentResult } from "./render/index.ts";
import { type ActiveRunHandle, runSubagent } from "./runner.ts";

export default function (pi: ExtensionAPI) {
	// Instance-local so /reload or shutdown never touches runs from another extension instance.
	const activeRuns = new Set<ActiveRunHandle>();

	pi.on("session_shutdown", () => {
		for (const run of [...activeRuns]) run.shutdown();
	});

	// Opportunistically clean saved full-report temp files older than 24 hours in the
	// parent session only (subagent children inherit PI_SUBAGENT_CHILD).
	pi.on("session_start", () => {
		if (!process.env.PI_SUBAGENT_CHILD) cleanupStaleReportFiles();
	});

	pi.registerTool({
		name: "subagent",
		label: "Subagent",
		description: [
			"Run one self-contained task in an isolated one-shot pi subprocess and return its final report.",
			"Use for noisy exploration (keep raw output out of your context), independent reviews/second opinions, parallel fan-out (emit multiple subagent tool calls in one turn; never call from codemode), or delegated edits.",
			"Subagents cannot spawn further subagents and cannot be steered mid-run.",
		].join(" "),
		parameters: SubagentParams,
		// Model-visible top-level tool, never callable through ctx.executeTool()/codemode.
		// Parallel fan-out stays native (multiple subagent tool calls in one turn), so every
		// subagent renders as its own top-level card instead of nested codemode activity.
		exposure: "model-only",

		execute(_toolCallId, params, signal, onUpdate, ctx) {
			return runSubagent({
				params,
				signal,
				onUpdate,
				ctx,
				host: pi,
				activeRuns,
			});
		},

		renderCall(args, theme, context) {
			return renderSubagentCall(args, theme, context);
		},

		renderResult(result, state, theme, context) {
			return renderSubagentResult(result, state, theme, context);
		},
	});
}
