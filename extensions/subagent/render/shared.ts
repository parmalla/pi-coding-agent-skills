import { visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import { fitAnsiLine, sanitize } from "../text.ts";
import type { SubagentDetails, ToolCallRecord } from "../types.ts";

// Width-safe wrapping component with hanging indent and exact line caching. Wraps the whole
// string once through pi's wrapTextWithAnsi so SGR state is tracked and re-applied on every
// continuation line (and across newlines) natively, with no truncateToWidth and no \x1b[0m.
// Note: restPrefix is expected to be plain spaces (all callers use space indents).
export class HangingText {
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

export function makeStatusHeader(d: SubagentDetails, theme: any): string {
	const rawStatus = d.status ?? "running";
	const status = sanitize(String(rawStatus));
	const icon =
		rawStatus === "running"
			? theme.fg("warning", "⏳")
			: rawStatus === "completed"
				? theme.fg("success", "✓")
				: rawStatus === "aborted"
					? theme.fg("warning", "⊘")
					: theme.fg("error", "✗");
	return (
		`${icon} ${theme.fg("toolTitle", theme.bold("subagent"))}` +
		theme.fg("muted", ` ${status}${d.model ? ` · ${sanitize(String(d.model))}` : ""}`)
	);
}

export function toolStatusPrefix(r: ToolCallRecord, theme: any): string {
	if (r.status === "error" || r.isError === true) return theme.fg("error", "✗ ");
	if (r.status === "running") return theme.fg("warning", "⏳ ");
	if (r.status === "cancelled") return theme.fg("warning", "⊘ ");
	return "";
}
