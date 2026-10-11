/**
 * UV Extension - Redirects Python tooling to uv equivalents
 *
 * This extension wraps the bash tool to:
 * 1. Prepend an intercepted-commands directory to PATH, containing shim scripts
 *    that intercept pip, pip3, poetry, python, and python3 and redirect to uv.
 * 2. Block forbidden command patterns (pip, poetry, python -m pip/venv/py_compile)
 *    at spawn time via a regex-based spawn hook.
 *
 * The policy itself lives in ./uv-guard.ts so that extensions replacing the bash
 * tool (ssh.ts) can enforce the same rules. This extension steps aside when pi
 * runs with --ssh, because two extensions may not register the same tool name.
 *
 * Originally by Armin Ronacher: https://github.com/mitsuhiko/agent-stuff/blob/main/extensions/uv.ts
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import { createBashTool } from "@earendil-works/pi-coding-agent";
import { checkUvCommand, sshModeRequested, uvCommandPrefix } from "../lib/uv-guard.ts";

export default function (pi: ExtensionAPI) {
	// ssh.ts registers its own bash tool in SSH mode; duplicate registration is an error.
	if (sshModeRequested()) return;

	const cwd = process.cwd();
	const bashTool = createBashTool(cwd, {
		commandPrefix: uvCommandPrefix,
		spawnHook: (ctx) => {
			const blockedMessage = checkUvCommand(ctx.command);
			if (blockedMessage) {
				throw new Error(blockedMessage);
			}
			return ctx;
		},
	});

	pi.registerTool(bashTool);
}