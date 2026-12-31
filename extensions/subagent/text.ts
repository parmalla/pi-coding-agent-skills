import { homedir } from "node:os";
import { visibleWidth } from "@earendil-works/pi-tui";

export function hashString(s: string): number {
	let h = 0x811c9dc5;
	for (let i = 0; i < s.length; i++) {
		h ^= s.charCodeAt(i);
		h = Math.imul(h, 0x01000193);
	}
	return h >>> 0;
}

export function sanitize(text: string): string {
	return String(text)
		.replace(/\r\n?/g, "\n")
		.replace(/\t/g, "  ")
		.replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, "")
		.replace(/\x1b\[[0-?]*[ -/]*[@-~]/g, "")
		.replace(/\x1b[@-Z\\-_]/g, "")
		.replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, "");
}

const graphemeSegmenter = new Intl.Segmenter(undefined, { granularity: "grapheme" });

// Slice whole grapheme clusters by display width; `end` is a UTF-16 offset in `s`.
export function graphemeSlice(s: string, maxCols: number): { text: string; end: number; fits: boolean } {
	if (maxCols <= 0) return { text: "", end: 0, fits: visibleWidth(s) === 0 };
	let cols = 0;
	let end = 0;
	for (const { segment, index } of graphemeSegmenter.segment(s)) {
		const w = visibleWidth(segment);
		if (cols + w > maxCols) return { text: s.slice(0, end), end, fits: false };
		cols += w;
		end = index + segment.length;
	}
	return { text: s, end: s.length, fits: true };
}

export function sliceTailVisible(s: string, maxCols: number): string {
	const segs = Array.from(graphemeSegmenter.segment(s), (x) => x.segment);
	let cols = 0;
	let start = segs.length;
	for (let i = segs.length - 1; i >= 0; i--) {
		const w = visibleWidth(segs[i]);
		if (cols + w > maxCols) break;
		cols += w;
		start = i;
	}
	return segs.slice(start).join("");
}

let cachedHome = "";
let cachedHomeRegex: RegExp | undefined;

export function shortenHome(s: string): string {
	const home = homedir();
	if (!home) return s;
	if (home !== cachedHome || !cachedHomeRegex) {
		const esc = home.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
		cachedHome = home;
		cachedHomeRegex = new RegExp(`(^|[\\s"'=(])${esc}(?=/)`, "g");
	}
	return s.replace(cachedHomeRegex, "$1~");
}

// Stage E: collapse deep path middles (works inside quotes and --flag= prefixes).
export function collapseMiddlePaths(s: string, widthBudget: number): string {
	const maxTok = Math.min(34, widthBudget);
	return s.replace(/(?:~\/|\/)[\p{L}\p{N}_.-]+(?:\/[\p{L}\p{N}_.-]+){3,}/gu, (path) => {
		if (visibleWidth(path) <= maxTok) return path;
		const isHome = path.startsWith("~/");
		const parts = (isHome ? path.slice(2) : path.slice(1)).split("/");
		return `${isHome ? "~/" : "/"}…/${parts.slice(-2).join("/")}`;
	});
}

// Cut a plain single-line string to <= budget cols, preferring a space boundary
// that fills a reasonable fraction of the budget, never returning "" unless budget is 0.
export function cutHeadClean(s: string, budget: number): { text: string; nextStart: number } {
	if (budget <= 0) return { text: "", nextStart: 0 };
	const g = graphemeSlice(s, budget);
	if (g.fits) return { text: g.text, nextStart: s.length };

	let sepIdx = -1;
	for (let i = g.text.length - 1; i >= 0; i--) {
		if (g.text[i] === " ") {
			sepIdx = i;
			break;
		}
	}
	if (sepIdx > 0 && visibleWidth(g.text.slice(0, sepIdx)) >= budget * 0.45) {
		let next = sepIdx;
		while (next < s.length && s[next] === " ") next++;
		return { text: s.slice(0, sepIdx), nextStart: next };
	}
	// Long unbroken token: slice at exact grapheme boundary so row budget is fully used.
	return { text: g.text, nextStart: g.end };
}

export function cleanCutTail(s: string, budget: number): string {
	if (budget <= 0) return "";
	if (visibleWidth(s) <= budget) return s;
	let cut = sliceHardGrapheme(s, budget).replace(/[\\|;]+$/g, "").trimEnd();
	// Drop short unclosed trailing quotes (never drop the whole string).
	const quotes = (cut.match(/(?<!\\)"/g) ?? []).length;
	if (quotes % 2 === 1) {
		const qpos = cut.lastIndexOf('"');
		const sp = cut.lastIndexOf(" ", qpos);
		if (qpos >= 0 && cut.length - qpos <= 30) {
			const candidate = cut.slice(0, sp >= 0 ? sp : qpos).replace(/[\\|;\s]+$/g, "");
			if (visibleWidth(candidate) >= Math.max(3, budget * 0.3)) cut = candidate;
		}
	}
	return cut;
}

export function sliceHardGrapheme(s: string, maxCols: number): string {
	return graphemeSlice(s, maxCols).text;
}

export function textOf(message: unknown): string {
	const content = (message as { content?: unknown })?.content;
	if (!Array.isArray(content)) return "";
	return content
		.filter((b): b is { type: string; text: string } => !!b && typeof b === "object" && b.type === "text")
		.map((b) => b.text)
		.join("\n")
		.trim();
}

export function formatDurationMs(ms: number): string {
	if (ms > 0 && ms < 100) return "<0.1s";
	return `${(ms / 1000).toFixed(1)}s`;
}

export function formatByteSize(bytes: number): string {
	if (bytes < 1024) return `${bytes} B`;
	return `${(bytes / 1024).toFixed(1)} KB`;
}

export function sliceWholeChars(s: string, maxChars: number): string {
	if (s.length <= maxChars) return s;
	let end = maxChars;
	const code = s.charCodeAt(end - 1);
	if (code >= 0xd800 && code <= 0xdbff) end -= 1; // do not split a UTF-16 surrogate pair
	return s.slice(0, Math.max(0, end));
}

export function truncateArgString(s: string, maxChars: number): string {
	const clean = sanitize(s);
	if (clean.length <= maxChars) return clean;
	const head = sliceWholeChars(clean, maxChars);
	return `${head}… [${Buffer.byteLength(clean, "utf8") - Buffer.byteLength(head, "utf8")} more bytes]`;
}

// Final width guard that slices only whole grapheme clusters and whole ANSI sequences.
export function fitAnsiLine(s: string, maxCols: number): string {
	if (visibleWidth(s) <= maxCols) return s;
	let i = 0;
	let acc = 0;
	let out = "";
	const ansiRe = /\x1b\[[0-?]*[ -/]*[@-~]/y;
	while (i < s.length) {
		ansiRe.lastIndex = i;
		const m = ansiRe.exec(s);
		if (m) {
			out += m[0];
			i = ansiRe.lastIndex;
			continue;
		}
		let nextEsc = s.indexOf("\x1b", i);
		if (nextEsc === -1) nextEsc = s.length;
		if (nextEsc <= i) nextEsc = i + 1;
		const chunk = s.slice(i, nextEsc);
		let consumed = 0;
		for (const { segment } of graphemeSegmenter.segment(chunk)) {
			const w = visibleWidth(segment);
			if (acc + w > maxCols) return out;
			out += segment;
			acc += w;
			consumed += segment.length;
		}
		i = consumed > 0 ? i + consumed : nextEsc;
	}
	return out;
}
