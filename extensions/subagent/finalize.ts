import { randomBytes } from "node:crypto";
import { writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { DEFAULT_MAX_BYTES, DEFAULT_MAX_LINES, truncateHead } from "@earendil-works/pi-coding-agent";
import { REPORT_TMP_PREFIX, STDERR_TAIL_CHARS } from "./config.ts";
import type { ToolTracker } from "./tracker.ts";
import type { ProcessOutcome, RunStatus, SubagentDetails, ToolUsage } from "./types.ts";

export interface FinalizeRunInput {
	details: SubagentDetails;
	tracker: Pick<ToolTracker, "snapshot">;
	outcome: ProcessOutcome;
	abortRequested: boolean;
	childAborted: boolean;
	lastError: string;
	lastStopReason: string;
	finalText: string;
	stderr: string;
}

export interface SubagentToolResult {
	content: Array<{ type: "text"; text: string }>;
	details: SubagentDetails & { isError: boolean };
	isError: boolean;
	/** Nested tool/compaction usage plus any assistant usage that could not be appended. */
	usage?: ToolUsage;
}

function tailChars(s: string, maxChars: number): string {
	let start = Math.max(0, s.length - maxChars);
	// Avoid slicing through a UTF-16 surrogate pair at the window boundary.
	const code = s.charCodeAt(start);
	if (start > 0 && code >= 0xdc00 && code <= 0xdfff) start++;
	return s.slice(start);
}

export function finalizeRun(input: FinalizeRunInput): SubagentToolResult {
	const {
		details,
		tracker,
		outcome,
		abortRequested,
		childAborted,
		lastError,
		lastStopReason,
		finalText,
		stderr,
	} = input;

	// Runner sets elapsed details.durationMs immediately before calling us.
	details.exitCode = outcome.code;
	if (outcome.signal) details.signal = outcome.signal;
	if (lastStopReason) details.stopReason = lastStopReason;
	if (stderr) details.stderrTail = tailChars(stderr, STDERR_TAIL_CHARS);

	let failureSummary = "";
	let report: string;
	let status: RunStatus;
	if (abortRequested || childAborted) {
		status = "aborted";
		failureSummary = lastError || "Subagent aborted.";
		report = failureSummary;
	} else if (outcome.spawnError || outcome.signal || outcome.code !== 0) {
		status = "failed";
		const reason =
			outcome.spawnError?.message ??
			(outcome.signal ? `terminated by signal ${outcome.signal}` : lastError || `exited with code ${outcome.code}`);
		failureSummary = `Subagent failed (${reason}).`;
		report = `${failureSummary}${stderr.trim() ? `\n\nstderr:\n${stderr.trim()}` : ""}`;
	} else if (lastStopReason === "error" || (lastError && !finalText)) {
		status = "failed";
		failureSummary = `Subagent failed: ${lastError || "stopReason error"}`;
		report = `${failureSummary}${stderr.trim() ? `\n\nstderr:\n${stderr.trim()}` : ""}`;
	} else {
		status = "completed";
		report = finalText || "(subagent produced no text output)";
	}
	details.status = status;
	details.error = status === "completed" ? undefined : failureSummary;

	// Settle after status is known; ToolTracker settles tracked and synthesized inner records.
	tracker.snapshot(status);

	const cappedReportText = truncateHead(finalText);
	details.reportText = cappedReportText.content;
	const initial = truncateHead(report);
	const reportWasTruncated = status === "completed" ? initial.truncated : cappedReportText.truncated;
	if (reportWasTruncated) details.reportTruncated = true;

	if (initial.truncated || reportWasTruncated) {
		// Preserve both diagnostics and full assistant output when a failed run overflows.
		const fullToSave =
			status === "completed"
				? report
				: finalText && finalText !== report
					? `${report}\n\n---\n\n${finalText}`
					: report;
		let savedPath: string | undefined;
		try {
			const tmpPath = path.join(tmpdir(), `${REPORT_TMP_PREFIX}${randomBytes(6).toString("hex")}.md`);
			writeFileSync(tmpPath, fullToSave, { mode: 0o600, flag: "wx" });
			savedPath = tmpPath;
			details.fullReportPath = tmpPath;
		} catch {
			/* temp file unavailable: render visible inline-truncation notice without path */
		}
		if (initial.truncated) {
			const body = truncateHead(report, {
				maxBytes: DEFAULT_MAX_BYTES - 1024,
				maxLines: DEFAULT_MAX_LINES - 2,
			});
			if (status === "completed") details.reportText = body.content;
			const notice = savedPath
				? `full report saved to ${savedPath}`
				: "ask the subagent to write large artifacts to a file and return its path";
			report = `${body.content}\n\n[Output truncated to ${Math.round(DEFAULT_MAX_BYTES / 1024)} KB — ${notice}.]`;
		} else if (savedPath) {
			// The model only sees content; point it to the saved full output when only reportText overflowed.
			report = `${report}\n\n[Full output saved to ${savedPath}]`;
		}
	}

	const isError = status !== "completed";
	return {
		content: [{ type: "text", text: report }],
		details: { ...details, isError },
		isError,
	};
}
