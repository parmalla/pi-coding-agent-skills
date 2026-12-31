import { type ChildProcess, spawn } from "node:child_process";
import { existsSync, readFileSync, readdirSync, statSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { REPORT_TMP_MAX_AGE_MS, REPORT_TMP_PREFIX } from "./config.ts";

export function getPiInvocation(args: string[]): { command: string; args: string[] } {
	const currentScript = process.argv[1];
	const isBunVirtual =
		currentScript !== undefined &&
		(currentScript.startsWith("/$bunfs/root/") || /^[A-Za-z]:[\\/]~BUN[\\/]root[\\/]/.test(currentScript));
	if (currentScript && !isBunVirtual && existsSync(currentScript)) {
		return { command: process.execPath, args: [currentScript, ...args] };
	}
	const execName = path.basename(process.execPath).toLowerCase();
	if (!/^(node|bun)(\.exe)?$/.test(execName)) {
		return { command: process.execPath, args };
	}
	return { command: "pi", args };
}

export function collectDescendants(rootPid: number): number[] {
	const all = new Map<number, number>(); // pid -> ppid
	try {
		for (const entry of readdirSync("/proc")) {
			if (!/^\d+$/.test(entry)) continue;
			try {
				const stat = readFileSync(`/proc/${entry}/stat`, "utf8");
				const ppid = Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[1]);
				all.set(Number(entry), ppid);
			} catch {
				/* process exited mid-scan */
			}
		}
	} catch {
		return [rootPid];
	}
	// Snapshot before killing so PIDs stay known even after reparenting to init.
	const result: number[] = [];
	const visited = new Set<number>();
	const stack = [rootPid];
	while (stack.length) {
		const pid = stack.pop()!;
		if (visited.has(pid)) continue;
		visited.add(pid);
		result.push(pid);
		for (const [candidate, ppid] of all) {
			if (ppid === pid && !visited.has(candidate)) stack.push(candidate);
		}
	}
	return result;
}

function readLinuxStartTime(pid: number): string | undefined {
	try {
		const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
		const idx = stat.lastIndexOf(")");
		if (idx < 0) return undefined;
		// Field 22 overall (starttime) is index 19 after the comm field (") ").
		const fields = stat.slice(idx + 2).trim().split(/\s+/);
		const token = fields[19];
		return token && /^\d+$/.test(token) ? token : undefined;
	} catch {
		return undefined;
	}
}

export function killTree(proc: ChildProcess, signal: NodeJS.Signals = "SIGTERM"): void {
	// Never signal an exited or reaped child.
	if (proc.pid === undefined || proc.exitCode !== null || proc.signalCode !== null) return;
	const pid = proc.pid;
	const pidStr = String(pid);
	if (!/^\d+$/.test(pidStr)) return;

	if (process.platform === "win32") {
		try {
			const tk = spawn("taskkill", ["/pid", pidStr, "/T", "/F"], { stdio: "ignore" });
			tk.on("error", () => {});
			tk.unref();
		} catch {
			/* ignore */
		}
		return;
	}

	// Pi's bash tool and MCP servers put children in separate process groups,
	// so kill the whole process tree rather than only the child's pgid.
	const pids = process.platform === "linux" ? collectDescendants(pid) : [];

	// Capture Linux start-time tokens before signaling so the escalation watchdog
	// never kills a recycled PID.
	const linuxTargets: Array<{ pid: string; start?: string }> = [];
	if (process.platform === "linux") {
		for (const p of pids) {
			const pStr = String(p);
			if (!/^\d+$/.test(pStr)) continue;
			linuxTargets.push({ pid: pStr, start: readLinuxStartTime(p) });
		}
	}

	try {
		process.kill(-pid, signal);
	} catch {
		try {
			process.kill(pid, signal);
		} catch {
			/* already gone */
		}
	}
	for (const p of pids) {
		if (p !== pid) {
			try {
				process.kill(p, signal);
			} catch {
				/* already gone */
			}
		}
	}

	if (signal === "SIGKILL") return;

	// Detached watchdog escalates to SIGKILL even if this parent process exits immediately.
	let script: string | undefined;
	if (process.platform === "linux") {
		const checks: string[] = [];
		for (const target of linuxTargets) {
			if (!/^\d+$/.test(target.pid)) continue;
			if (target.start !== undefined) {
				checks.push(
					`if [ -r /proc/${target.pid}/stat ]; then cur=$(awk '{ s=$0; sub(/^.*\\) /, "", s); split(s, a, " "); print a[20] }' /proc/${target.pid}/stat 2>/dev/null); [ "$cur" = "${target.start}" ] && kill -KILL ${target.pid} 2>/dev/null; fi`,
				);
			} else {
				// Restricted/unreadable /proc: retain SIGKILL escalation rather than dropping the watchdog.
				checks.push(`kill -KILL ${target.pid} 2>/dev/null || true`);
			}
		}
		script = checks.length > 0
			? `sleep 3\n${checks.join("\n")}\n`
			: `sleep 3; kill -KILL -${pidStr} ${pidStr} 2>/dev/null || true`;
	} else {
		script = `sleep 3; kill -KILL -${pidStr} ${pidStr} 2>/dev/null || true`;
	}

	try {
		const watchdog = spawn("sh", ["-c", script], {
			detached: true,
			stdio: "ignore",
		});
		watchdog.on("error", () => {});
		watchdog.unref();
	} catch {
		/* ignore */
	}
}

export function spawnOrphanWatcher(proc: ChildProcess): ChildProcess | undefined {
	if (process.platform === "win32" || proc.pid === undefined) return undefined;
	const pidStr = String(proc.pid);
	if (!/^\d+$/.test(pidStr)) return undefined;
	const script = [
		`while kill -0 ${pidStr} 2>/dev/null; do`,
		`  if ! kill -0 ${process.pid} 2>/dev/null; then`,
		`    kill -TERM -${pidStr} ${pidStr} 2>/dev/null`,
		`    pkill -TERM -P ${pidStr} 2>/dev/null`,
		`    sleep 2`,
		`    pkill -KILL -P ${pidStr} 2>/dev/null`,
		`    kill -KILL -${pidStr} ${pidStr} 2>/dev/null`,
		`    break`,
		`  fi`,
		`  sleep 0.5`,
		`done`,
	].join("\n");
	try {
		const watcher = spawn("sh", ["-c", script], { detached: true, stdio: "ignore" });
		watcher.on("error", () => {});
		watcher.unref();
		return watcher;
	} catch {
		return undefined;
	}
}

export function cleanupStaleReportFiles(): void {
	try {
		const dir = tmpdir();
		const cutoff = Date.now() - REPORT_TMP_MAX_AGE_MS;
		for (const name of readdirSync(dir)) {
			if (!name.startsWith(REPORT_TMP_PREFIX) || !name.endsWith(".md")) continue;
			const full = path.join(dir, name);
			try {
				if (statSync(full).mtimeMs < cutoff) unlinkSync(full);
			} catch {
				/* ignore races or permission issues */
			}
		}
	} catch {
		/* ignore temp dir scan failure */
	}
}
