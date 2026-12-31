import { visibleWidth, wrapTextWithAnsi } from "@earendil-works/pi-tui";
import {
	cleanCutTail,
	collapseMiddlePaths,
	cutHeadClean,
	sanitize,
	shortenHome,
	sliceHardGrapheme,
	sliceTailVisible,
} from "./text.ts";

function tailFor(fullSource: string, remainder: string): string {
	// Shell pipeline stages separated by " | " (skip || and tiny fragments).
	const pipes = fullSource.split(/\s\|\s/);
	if (pipes.length > 1) {
		for (let i = pipes.length - 1; i >= 1; i--) {
			const stage = pipes[i].replace(/\|+/g, "").trim();
			if (stage && visibleWidth(stage) <= 24) return `| ${stage}`;
		}
	}
	// Trailing file path / basename (handles JSON "path":".../x.ts"} endings, skips bare domains).
	const unbracketed = fullSource.replace(/["')\]}]+$/g, "").trimEnd();
	const lastTok = (unbracketed.split(/\s+/).pop() ?? "").replace(/^["'(]+/, "").replace(/["')\]}]+$/g, "");
	const base = lastTok.split("/").pop() ?? "";
	const hasExt = /\.[A-Za-z]{1,5}$/.test(base);
	const isBareDomain = !lastTok.includes("/") && /\.(com|org|net|io|co|ai|edu|gov|dev)$/i.test(lastTok);
	if (hasExt && !isBareDomain) {
		return sliceTailVisible(base, 20);
	}
	// Fallback: last meaningful word of remainder so a splice never shows a bare " …".
	const lastWord = remainder.replace(/["')\]}]+$/g, "").trim().split(/\s+/).pop() ?? "";
	return lastWord && lastWord.length <= 20 ? lastWord : "";
}

export interface ActivityRow {
	indent: string;
	head: string;
	spliced?: boolean;
	tail?: string;
}

// A + D + E funnel (exact column budgets, direct source offsets, no re-join artifacts):
//   E (adaptive): `~` always; collapse deep path middles only if line overflows.
//   A: up to 2 visual rows; row 1 budget = w, row 2 budget = w - 2 (hanging indent).
//   D: only if remainder exceeds row 2's budget, splice row 2 keeping a meaningful tail.
export function formatActivityRows(entry: string, contentWidth: number): ActivityRow[] {
	const s = sanitize(String(entry)).replace(/\s+/g, " ").trim();
	if (!s) return [];
	const w = Math.max(1, contentWidth);
	if (w === 1) return [{ indent: "", head: "…" }];
	const tightW = Math.max(1, w - 2);
	if (w < 12) {
		return visibleWidth(s) <= w ? [{ indent: "", head: s }] : [{ indent: "", head: sliceHardGrapheme(s, tightW) + "…" }];
	}

	const sHome = shortenHome(s);
	if (visibleWidth(sHome) <= w) return [{ indent: "", head: sHome }];

	const compacted = collapseMiddlePaths(sHome, w);
	if (visibleWidth(compacted) <= w) return [{ indent: "", head: compacted }];

	// Stage A (lossless): wrap at word boundaries using the tighter row-2 budget
	// (w - 2) so EVERY resulting row fits both row 1 and indented row 2.
	const wrapped = wrapTextWithAnsi(compacted, tightW).map((l) => l.trimEnd());
	if (wrapped.length <= 2) {
		return wrapped.map((head, i) => ({ indent: i === 0 ? "" : "  ", head }));
	}

	// Overflows 2 rows -> Stage D. Compute row 1 with word preference at full row-1 budget,
	// and derive the exact remainder from the source string (never re-join with " ").
	const wFull = wrapTextWithAnsi(compacted, w).map((l) => l.trimEnd());
	let row1Text = wFull[0];
	let offset = row1Text.length;
	if (!compacted.startsWith(row1Text)) {
		const fallback = cutHeadClean(compacted, w);
		row1Text = fallback.text;
		offset = fallback.nextStart;
	} else {
		while (offset < compacted.length && compacted[offset] === " ") offset++;
	}
	const rest = compacted.slice(offset);
	const row1: ActivityRow = { indent: "", head: row1Text };
	const row2Budget = Math.max(1, w - 2); // exact: indent("  ") + head <= w
	if (visibleWidth(rest) <= row2Budget) {
		return [row1, { indent: "  ", head: rest }];
	}

	// Stage D: row 2 overflows — splice it while preserving a tail when budget allows.
	let tail = tailFor(compacted, rest);
	let markerW = 3; // " … " or " …" (see renderer)
	let avail = w - 2 - markerW - (tail ? visibleWidth(tail) : 0);
	if (tail && avail < 6) {
		tail = sliceTailVisible(tail, Math.max(4, Math.floor(w * 0.3)));
		avail = w - 2 - markerW - (tail ? visibleWidth(tail) : 0);
	}
	if (!tail || avail < 4) {
		tail = "";
		markerW = 2; // trailing " …" without trailing space
		avail = Math.max(1, w - 2 - markerW);
	}
	const head = cleanCutTail(rest, avail);
	// If nothing was actually omitted (e.g. backoff matched rest length), don't show an ellipsis.
	if (visibleWidth(head) >= visibleWidth(rest)) {
		return [row1, { indent: "  ", head: rest }];
	}
	const cleanTail = tail && !head.endsWith(tail) ? tail : "";
	return [row1, { indent: "  ", head, spliced: true, ...(cleanTail ? { tail: cleanTail } : {}) }];
}
