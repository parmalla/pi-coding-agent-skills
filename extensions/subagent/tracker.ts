import {
	MAX_STORED_INNER_PER_CODEMODE,
	MAX_STORED_TOP_LEVEL_CALLS,
} from "./config.ts";
import {
	buildToolRecord,
	compactRawArgs,
	formatToolCall,
	getInnerCalls,
	innerRealToolCount,
	isModelPseudoCall,
} from "./records.ts";
import { sanitize, textOf, truncateArgString } from "./text.ts";
import type {
	RunStatus,
	SubagentDetails,
	ToolCallRecord,
	ToolCallStatus,
} from "./types.ts";

const TOP_LEVEL_HEAD_COUNT = 100;
const INNER_HEAD_COUNT = 64;

export class ToolTracker {
	private readonly details: SubagentDetails;
	private readonly tracked = new Map<string, { record: ToolCallRecord; startedAt: number }>();
	private readonly seenOrder: string[] = [];
	private readonly parentOf = new Map<string, string>();
	private readonly codemodeSnapshots = new Map<string, Array<Record<string, any>>>();
	private readonly synthRecords = new Map<string, ToolCallRecord>();
	private readonly synthStartedAt = new Map<string, number>();
	private readonly endedIds = new Set<string>();

	constructor(details: SubagentDetails) {
		this.details = details;
	}

	handleEvent(event: Record<string, any>): void {
		if (!event || typeof event !== "object") return;
		if (event.type === "tool_execution_start") {
			this.handleStart(event);
		} else if (event.type === "tool_execution_update") {
			this.handleUpdate(event);
		} else if (event.type === "tool_execution_end") {
			this.handleEnd(event);
		}
	}

	snapshot(finalStatus?: RunStatus): void {
		const isFinal = finalStatus === "completed" || finalStatus === "failed" || finalStatus === "aborted";
		const now = Date.now();

		const childrenByParent = new Map<string, ToolCallRecord[]>();
		for (const id of this.seenOrder) {
			const t = this.tracked.get(id);
			if (!t) continue;
			if (t.record.status === "running") t.record.durationMs = Math.max(0, now - t.startedAt);
			const pid = this.nestedParentOf(id);
			if (pid) {
				const arr = childrenByParent.get(pid) ?? [];
				arr.push(t.record);
				childrenByParent.set(pid, arr);
			}
		}
		// Compute inner calls first so snapshot-only / models.* records are synthesized before
		// final settlement; all innerCalls entries are references into tracked/synthRecords.
		for (const t of this.tracked.values()) {
			if (t.record.name === "codemode") {
				const inner = this.computeInnerCalls(t.record.id, childrenByParent.get(t.record.id) ?? []);
				t.record.innerCalls = inner;
				t.record.innerToolCount = inner.filter((c) => !isModelPseudoCall(c)).length;
			}
		}

		if (isFinal) {
			const settleStatus: ToolCallStatus = finalStatus === "completed" ? "done" : "cancelled";
			const settledAt = Date.now();
			for (const t of this.tracked.values()) {
				if (t.record.status === "running") {
					t.record.status = settleStatus;
					t.record.durationMs = Math.max(0, settledAt - t.startedAt);
				}
			}
			for (const [key, rec] of this.synthRecords) {
				if (rec.status === "running") {
					rec.status = settleStatus;
					const startedAt = this.synthStartedAt.get(key) ?? settledAt;
					rec.durationMs = Math.max(0, settledAt - startedAt);
				}
			}
		}

		const allTop: ToolCallRecord[] = [];
		for (const id of this.seenOrder) {
			const t = this.tracked.get(id);
			if (t && !this.nestedParentOf(id)) allTop.push(t.record);
		}
		const topNonCode = allTop.filter((r) => r.name !== "codemode").length;
		const innerTotal = allTop.reduce(
			(sum, r) => sum + (r.name === "codemode" ? innerRealToolCount(r) : 0),
			0,
		);
		let stored = allTop;
		if (allTop.length > MAX_STORED_TOP_LEVEL_CALLS) {
			stored = [
				...allTop.slice(0, TOP_LEVEL_HEAD_COUNT),
				...allTop.slice(-(MAX_STORED_TOP_LEVEL_CALLS - TOP_LEVEL_HEAD_COUNT)),
			];
		}
		const omitted = allTop.length - stored.length;
		if (omitted > 0) this.details.omittedToolCalls = omitted;
		else delete this.details.omittedToolCalls;
		this.details.toolCalls = stored.map((r) => this.cloneForStorage(r));
		this.details.toolInnerCount = innerTotal;
		this.details.toolCount = topNonCode + innerTotal;
	}

	private handleStart(event: Record<string, any>): void {
		const id = String(event.toolCallId ?? "");
		if (!id) return;
		const toolName = String(event.toolName || "tool");
		const argsObj = event.args && typeof event.args === "object" ? event.args : undefined;
		let entry = this.tracked.get(id);
		if (!entry) {
			entry = { record: buildToolRecord(id, toolName, argsObj), startedAt: Date.now() };
			this.tracked.set(id, entry);
			this.seenOrder.push(id);
		}
		let pid =
			typeof event.parentToolCallId === "string" &&
			event.parentToolCallId &&
			event.parentToolCallId !== id
				? event.parentToolCallId
				: undefined;
		if (!pid && toolName !== "codemode") {
			// Fallback when parentToolCallId is absent (e.g. older pi versions).
			const runningCm: string[] = [];
			for (const [k, t] of this.tracked) {
				if (t.record.name === "codemode" && t.record.status === "running") runningCm.push(k);
			}
			const prefixMatches = runningCm.filter((cmId) => id.startsWith(`${cmId}/`));
			if (prefixMatches.length === 1) pid = prefixMatches[0];
		}
		if (pid) this.parentOf.set(id, pid);
	}

	private handleUpdate(event: Record<string, any>): void {
		const id = String(event.toolCallId ?? "");
		const t = this.tracked.get(id);
		if (t && t.record.name === "codemode") {
			const calls = event.partialResult?.details?.calls;
			if (Array.isArray(calls)) this.codemodeSnapshots.set(id, calls);
		}
	}

	private handleEnd(event: Record<string, any>): void {
		const id = String(event.toolCallId ?? "");
		const t = this.tracked.get(id);
		this.endedIds.add(id);
		if (t) {
			t.record.status = event.isError ? "error" : "done";
			t.record.isError = Boolean(event.isError);
			t.record.durationMs =
				typeof event.durationMs === "number" ? event.durationMs : Math.max(0, Date.now() - t.startedAt);
			if (event.isError) {
				const errText = textOf(event.result);
				if (errText) t.record.error = truncateArgString(errText, 200).replace(/\s+/g, " ").trim();
			}
			if (t.record.name === "codemode") {
				const calls = event.result?.details?.calls;
				if (Array.isArray(calls)) this.codemodeSnapshots.set(id, calls);
			}
		}
	}

	private nestedParentOf(id: string): string | undefined {
		const p = this.parentOf.get(id);
		return p && this.tracked.get(p)?.record.name === "codemode" ? p : undefined;
	}

	private normCodemodeStatus(s: unknown): ToolCallStatus {
		if (s === "running") return "running";
		if (s === "error") return "error";
		if (s === "cancelled") return "cancelled";
		return "done"; // "done" / "ok" / unknown completed states
	}

	private parsePreviewArgs(v: unknown): Record<string, unknown> | undefined {
		if (v && typeof v === "object" && !Array.isArray(v)) return v as Record<string, unknown>;
		if (typeof v === "string") {
			try {
				const parsed = JSON.parse(v);
				if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) return parsed;
			} catch {
				/* preview string may be length-clipped */
			}
		}
		return undefined;
	}

	private applySnapshotFields(rec: ToolCallRecord, st: ToolCallStatus, dur?: number, err?: string): void {
		// Real tool_execution_end status/duration is authoritative, while the final
		// codemode snapshot may supply a missing error reason. Non-ended inner calls
		// (including models.* pseudo-calls) do accept final snapshot status updates.
		if (!this.endedIds.has(rec.id)) {
			if (rec.status === "running" || st !== "running") rec.status = st;
			if (dur !== undefined) rec.durationMs = dur;
		}
		if (err && rec.status === "error") rec.error = err;
	}

	private computeInnerCalls(cmId: string, children: ToolCallRecord[]): ToolCallRecord[] {
		const ordered: ToolCallRecord[] = [];
		const usedIds = new Set<string>();
		const emittedIds = new Set<string>();
		const byName = new Map<string, ToolCallRecord[]>();
		for (const ch of children) {
			const list = byName.get(ch.name) ?? [];
			list.push(ch);
			byName.set(ch.name, list);
		}
		// Monotonic cursors over unused items (invariant: everything before cursor is in usedIds)
		// avoid O(N^2) children.find scans when hundreds of inner calls run in parallel.
		const nameCursor = new Map<string, number>();
		let anyCursor = 0;
		const takeFromList = (
			list: ToolCallRecord[],
			getCursor: () => number,
			setCursor: (n: number) => void,
		): ToolCallRecord | undefined => {
			let idx = getCursor();
			while (idx < list.length && usedIds.has(list[idx].id)) idx++;
			if (idx >= list.length) {
				setCursor(list.length);
				return undefined;
			}
			const found = list[idx];
			usedIds.add(found.id);
			setCursor(idx + 1);
			return found;
		};
		const takeForName = (name: string) => {
			const list = byName.get(name);
			return list
				? takeFromList(
						list,
						() => nameCursor.get(name) ?? 0,
						(n) => nameCursor.set(name, n),
					)
				: undefined;
		};
		const takeAny = () => takeFromList(children, () => anyCursor, (n) => (anyCursor = n));
		const pushUnique = (rec: ToolCallRecord) => {
			if (emittedIds.has(rec.id)) return;
			emittedIds.add(rec.id);
			ordered.push(rec);
		};

		const snap = this.codemodeSnapshots.get(cmId) ?? [];
		snap.forEach((c, idx) => {
			if (!c || typeof c !== "object") return;
			const cid = typeof c.id === "string" ? c.id : "";
			const st = this.normCodemodeStatus(c.status);
			const dur = typeof c.durationMs === "number" ? c.durationMs : undefined;
			const err = typeof c.error === "string" ? sanitize(c.error) : undefined;

			if (cid && this.tracked.has(cid) && this.parentOf.get(cid) === cmId) {
				const rec = this.tracked.get(cid)!.record;
				this.applySnapshotFields(rec, st, dur, err);
				if (!usedIds.has(cid)) {
					usedIds.add(cid);
					pushUnique(rec);
				}
				return;
			}
			if (cid.endsWith("/?")) {
				const cName = typeof c.name === "string" ? c.name : "";
				// Named placeholders must match a child of the same tool name; only unnamed
				// placeholders fall back to any unused child.
				const match = cName ? takeForName(cName) : takeAny();
				if (match) {
					this.applySnapshotFields(match, st, dur, err);
					pushUnique(match);
					return;
				}
			}
			// models.* pseudo-calls (no tool_execution_start) or unobserved inner calls: synthesize
			// with a stable key so repeated snapshots reuse the same logical record without duplicates.
			const key = cid && !cid.endsWith("/?") ? `cm-detail:${cid}` : `cm-slot:${cmId}:${idx}`;
			const parsed = this.parsePreviewArgs(c.args);
			let synth = this.synthRecords.get(key);
			if (!synth) {
				const name = String(c.name || "tool");
				const summary =
					name.startsWith("models.") && typeof c.args === "string"
						? `${name} ${sanitize(c.args)}`
						: parsed
							? formatToolCall(name, parsed)
							: typeof c.args === "string" && c.args
								? `${name} ${truncateArgString(c.args, 200)}`
								: name;
				const raw = parsed ? compactRawArgs(name, parsed) : undefined;
				synth = {
					id: key,
					name,
					summary,
					...(raw && Object.keys(raw).length > 0 ? { rawArgs: raw } : {}),
					status: st,
				};
				this.synthRecords.set(key, synth);
				this.synthStartedAt.set(key, Date.now());
			}
			this.applySnapshotFields(synth, st, dur, err);
			pushUnique(synth);
		});
		for (const ch of children) {
			if (!usedIds.has(ch.id) && !emittedIds.has(ch.id)) {
				usedIds.add(ch.id);
				pushUnique(ch);
			}
		}
		return ordered;
	}

	private cloneForStorage(r: ToolCallRecord): ToolCallRecord {
		const copy: ToolCallRecord = { ...r };
		if (r.rawArgs) copy.rawArgs = { ...r.rawArgs };
		if (r.innerCalls !== undefined) {
			const inner = getInnerCalls(r);
			const cloneInner = (c: ToolCallRecord): ToolCallRecord => {
				const innerCopy: ToolCallRecord = { ...c };
				if (c.rawArgs) innerCopy.rawArgs = { ...c.rawArgs };
				return innerCopy;
			};
			if (inner.length > MAX_STORED_INNER_PER_CODEMODE) {
				const headCount = INNER_HEAD_COUNT;
				const tailCount = MAX_STORED_INNER_PER_CODEMODE - headCount;
				copy.innerCalls = [
					...inner.slice(0, headCount),
					...inner.slice(-tailCount),
				].map(cloneInner);
				copy.omittedInnerCalls = inner.length - MAX_STORED_INNER_PER_CODEMODE;
			} else {
				copy.innerCalls = inner.map(cloneInner);
				delete copy.omittedInnerCalls;
			}
		}
		return copy;
	}
}
