/**
 * Shared uv guard policy.
 *
 * Extracted from uv.ts so that extensions which replace the bash tool
 * (for example ssh.ts, which runs bash over SSH) can enforce the same
 * pip/poetry/python policy without registering a second "bash" tool.
 *
 * Originally by Armin Ronacher: https://github.com/mitsuhiko/agent-stuff/blob/main/extensions/uv.ts
 */

import { dirname, join } from "path";
import { fileURLToPath } from "url";

const __dirname = dirname(fileURLToPath(import.meta.url));

/** Directory of shim scripts that intercept pip, pip3, poetry, python, and python3. */
export const interceptedCommandsPath = join(__dirname, "..", "intercepted-commands");

/** Shell prefix that puts the intercepted-commands shims first on PATH. */
export const uvCommandPrefix = `export PATH="${interceptedCommandsPath}:$PATH"`;

/**
 * Returns an error message if the command violates the uv policy, otherwise null.
 *
 * Blocked:
 * - pip, pip3
 * - poetry
 * - python -m pip / -m venv / -m py_compile
 */
export function checkUvCommand(command: string): string | null {
	// Match commands at the start of a shell segment (start/newline/; /&& /|| /|)
	const pipCommandPattern = /(?:^|\n|[;|&]{1,2})\s*(?:\S+\/)?pip\s*(?:$|\s)/m;
	const pip3CommandPattern = /(?:^|\n|[;|&]{1,2})\s*(?:\S+\/)?pip3\s*(?:$|\s)/m;
	const poetryCommandPattern = /(?:^|\n|[;|&]{1,2})\s*(?:\S+\/)?poetry\s*(?:$|\s)/m;

	// Match python invocations including explicit paths like .venv/bin/python
	// and .venv/bin/python3.12.
	const pythonPipPattern =
		/(?:^|\n|[;|&]{1,2})\s*(?:\S+\/)?python(?:3(?:\.\d+)?)?\b[^\n;|&]*(?:\s-m\s*pip\b|\s-mpip\b)/m;
	const pythonVenvPattern =
		/(?:^|\n|[;|&]{1,2})\s*(?:\S+\/)?python(?:3(?:\.\d+)?)?\b[^\n;|&]*(?:\s-m\s*venv\b|\s-mvenv\b)/m;
	const pythonPyCompilePattern =
		/(?:^|\n|[;|&]{1,2})\s*(?:\S+\/)?python(?:3(?:\.\d+)?)?\b[^\n;|&]*(?:\s-m\s*py_compile\b|\s-mpy_compile\b)/m;

	if (pipCommandPattern.test(command)) {
		return [
			"Error: pip is disabled. Use uv instead:",
			"",
			"  To install a package for a script: uv run --with PACKAGE python script.py",
			"  To add a dependency to the project: uv add PACKAGE",
			"",
		].join("\n");
	}

	if (pip3CommandPattern.test(command)) {
		return [
			"Error: pip3 is disabled. Use uv instead:",
			"",
			"  To install a package for a script: uv run --with PACKAGE python script.py",
			"  To add a dependency to the project: uv add PACKAGE",
			"",
		].join("\n");
	}

	if (poetryCommandPattern.test(command)) {
		return [
			"Error: poetry is disabled. Use uv instead:",
			"",
			"  To initialize a project: uv init",
			"  To add a dependency: uv add PACKAGE",
			"  To sync dependencies: uv sync",
			"  To run commands: uv run COMMAND",
			"",
		].join("\n");
	}

	if (pythonPipPattern.test(command)) {
		return [
			"Error: 'python -m pip' is disabled. Use uv instead:",
			"",
			"  To install a package for a script: uv run --with PACKAGE python script.py",
			"  To add a dependency to the project: uv add PACKAGE",
			"",
		].join("\n");
	}

	if (pythonVenvPattern.test(command)) {
		return [
			"Error: 'python -m venv' is disabled. Use uv instead:",
			"",
			"  To create a virtual environment: uv venv",
			"",
		].join("\n");
	}

	if (pythonPyCompilePattern.test(command)) {
		return [
			"Error: 'python -m py_compile' is disabled because it writes .pyc files to __pycache__.",
			"",
			"  To verify syntax without bytecode output: uv run python -m ast path/to/file.py >/dev/null",
			"",
		].join("\n");
	}

	return null;
}

/** True when pi was launched with --ssh, i.e. ssh.ts owns the bash tool. */
export function sshModeRequested(): boolean {
	const argv = process.argv;
	if (argv.includes("--ssh")) return true;
	return argv.some((a) => a.startsWith("--ssh="));
}