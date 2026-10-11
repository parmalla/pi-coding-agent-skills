/**
 * Pi Sessions Extension - Open the local session browser
 *
 * Registers the `/pi-sessions` command (and a ctrl+shift+s shortcut) which
 * starts the pi-sessions local web UI and opens it in the browser.
 *
 * This is a user-facing integration point, not a model capability: the app
 * lives in tools/pi-sessions/ and is never invoked by the agent on its own.
 * Preferring the systemd service keeps one long-lived server instead of a
 * process per invocation.
 *
 * Command name is deliberately `/pi-sessions`, matching the launcher
 * (`pi-sessions`), the unit (`pi-sessions.service`), and the directory, and to
 * stay legible next to the built-in `/session`.
 */

import type { ExtensionAPI, ExtensionCommandContext, ExtensionContext } from "@earendil-works/pi-coding-agent";
import { Key } from "@earendil-works/pi-tui";
import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const appPath = join(dirname(fileURLToPath(import.meta.url)), "..", "tools", "pi-sessions", "pi-sessions.py");
const launcher = join(homedir(), "bin", "pi-sessions");
const unitName = "pi-sessions.service";
const port = 8787;
const url = `http://127.0.0.1:${port}/`;

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function run(command: string, args: string[]): Promise<number> {
	return new Promise((resolve) => {
		const child = spawn(command, args, { stdio: "ignore" });
		child.on("error", () => resolve(-1));
		child.on("exit", (code) => resolve(code ?? -1));
	});
}

async function isServing(): Promise<boolean> {
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), 500);
	try {
		const response = await fetch(url, { signal: controller.signal });
		return response.ok;
	} catch {
		return false;
	} finally {
		clearTimeout(timer);
	}
}

async function waitForServer(timeoutMs: number): Promise<boolean> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (await isServing()) return true;
		await sleep(250);
	}
	return false;
}

function unitInstalled(): boolean {
	const configHome = process.env.XDG_CONFIG_HOME || join(homedir(), ".config");
	return existsSync(join(configHome, "systemd", "user", unitName));
}

function openInBrowser(target: string): Promise<number> {
	const opener = process.platform === "darwin" ? "open" : "xdg-open";
	return run(opener, [target]);
}

async function launch(ctx: ExtensionContext): Promise<void> {
	if (await isServing()) {
		await openInBrowser(url);
		ctx.ui.notify(`pi-sessions already running - opened ${url}`, "info");
		return;
	}

	if (unitInstalled()) {
		const started = await run("systemctl", ["--user", "start", unitName]);
		if (started === 0 && (await waitForServer(5000))) {
			await openInBrowser(url);
			ctx.ui.notify(`pi-sessions started - ${url}`, "info");
			return;
		}
		ctx.ui.notify(`could not start ${unitName} - check: journalctl --user -u pi-sessions`, "error");
		return;
	}

	// No service installed; run the app directly for this session.
	const command = existsSync(launcher) ? launcher : "uv";
	const args = existsSync(launcher) ? ["--port", String(port)] : ["run", appPath, "--port", String(port)];
	const child = spawn(command, args, { detached: true, stdio: "ignore" });
	child.unref();

	if (await waitForServer(8000)) {
		await openInBrowser(url);
		ctx.ui.notify(`pi-sessions started - ${url}`, "info");
		return;
	}
	ctx.ui.notify("pi-sessions did not start; run tools/pi-sessions/install.sh to install the service", "error");
}

export default function (pi: ExtensionAPI) {
	const handler = async (_args: string, ctx: ExtensionCommandContext) => {
		try {
			await launch(ctx);
		} catch (error) {
			ctx.ui.notify(`pi-sessions failed: ${error instanceof Error ? error.message : String(error)}`, "error");
		}
	};

	pi.registerCommand("pi-sessions", {
		description: "Open the local pi session browser (rename, trash, search sessions)",
		handler,
	});

	pi.registerShortcut(Key.ctrlShift("s"), {
		description: "Open the pi session browser",
		handler: async (ctx) => {
			try {
				await launch(ctx);
			} catch (error) {
				ctx.ui.notify(`pi-sessions failed: ${error instanceof Error ? error.message : String(error)}`, "error");
			}
		},
	});
}
