import { Text, truncateToWidth } from "@earendil-works/pi-tui";
import { formatActivityRows } from "../activity.ts";
import { formatUsage, getInnerCalls, getToolRecords, normalizeToolLine } from "../records.ts";
import { sanitize } from "../text.ts";
import type { SubagentDetails } from "../types.ts";
import { makeStatusHeader } from "./shared.ts";

export function renderSubagentCall(
	args: { task?: string; model?: string; tools?: string[] } | undefined,
	theme: any,
	context: any,
): Text {
	const a = args ?? {};
	// Show the full prompt (Text wraps it to the session width); never slice it off.
	const text = (context?.lastComponent instanceof Text ? context.lastComponent : undefined) ?? new Text("", 0, 0);
	const fullTask = a.task ? sanitize(a.task).trim() : "...";
	let content = theme.fg("toolTitle", theme.bold("subagent")) + "\n" + theme.fg("toolOutput", fullTask);
	const meta = [
		a.model ? `model: ${sanitize(String(a.model))}` : undefined,
		Array.isArray(a.tools) ? `tools: ${sanitize(a.tools.join(", "))}` : undefined,
	].filter(Boolean);
	if (meta.length) content += `\n${theme.fg("muted", meta.join("  ·  "))}`;
	text.setText(content);
	return text;
}

export function renderFallbackResult(rawText: string): Text {
	return new Text(sanitize(rawText) || "(no output)", 0, 0);
}

const MAX_TOOL_ROWS = 12;

class CollapsedView {
	private d: SubagentDetails;
	private theme: any;
	private cleanSummaries: string[];
	private cachedWidth = -1;
	private cachedLines: string[] | undefined;

	constructor(d: SubagentDetails, theme: any) {
		this.d = d;
		this.theme = theme;
		this.cleanSummaries = buildCleanSummaries(d);
	}

	update(d: SubagentDetails, theme: any): void {
		this.d = d;
		this.theme = theme;
		this.cleanSummaries = buildCleanSummaries(d);
		this.invalidate();
	}

	invalidate(): void {
		this.cachedWidth = -1;
		this.cachedLines = undefined;
	}

	render(width: number): string[] {
		if (width === this.cachedWidth && this.cachedLines) return this.cachedLines;
		const w = Math.max(1, width);
		const theme = this.theme;
		const d = this.d;
		const hardFit = (line: string) => truncateToWidth(line, w, "");
		const lines = [hardFit(makeStatusHeader(d, theme))];

		const allRows: string[] = [];
		for (const summary of this.cleanSummaries) {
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
		this.cachedWidth = width;
		this.cachedLines = lines;
		return lines;
	}
}

function buildCleanSummaries(d: SubagentDetails): string[] {
	// Collapsed card: top-level records only (codemode inner calls nested in Ctrl+O with a
	// render-time inner-count badge here). Budget unchanged: at most 12 visual rows for the
	// tool log (11 + a hint row when overflowing). Error and usage footer stay pinned below.
	return getToolRecords(d).map((r) => {
		const innerCount = getInnerCalls(r).length + Math.max(0, Number(r.omittedInnerCalls) || 0);
		return r.name === "codemode" && innerCount > 0 ? `${r.summary} (${innerCount} inner)` : r.summary;
	});
}

export function renderCollapsedResult(
	d: SubagentDetails,
	theme: any,
	context?: any,
): { render(width: number): string[]; invalidate(): void } {
	const prev = context?.lastComponent;
	if (prev instanceof CollapsedView) {
		prev.update(d, theme);
		return prev;
	}
	return new CollapsedView(d, theme);
}
