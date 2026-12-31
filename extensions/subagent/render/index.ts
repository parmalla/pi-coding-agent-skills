import { renderCollapsedResult, renderFallbackResult, renderSubagentCall } from "./collapsed.ts";
import { renderExpandedResult } from "./expanded.ts";
import type { SubagentDetails } from "../types.ts";

export { renderSubagentCall };

export function renderSubagentResult(
	result: any,
	state: { expanded: boolean; isPartial?: boolean },
	theme: any,
	context: any,
): any {
	const d = result.details as SubagentDetails | undefined;
	const rawText = (Array.isArray(result.content) ? result.content : [])
		.filter((c): c is { type: string; text: string } => c && c.type === "text" && typeof c.text === "string")
		.map((c) => c.text)
		.join("\n")
		.trim();
	if (!d || typeof d !== "object") return renderFallbackResult(rawText);

	const { expanded, isPartial } = state;
	if (expanded) {
		return renderExpandedResult(d, rawText, theme, context, Boolean(isPartial ?? context?.isPartial));
	}
	return renderCollapsedResult(d, theme, context);
}
