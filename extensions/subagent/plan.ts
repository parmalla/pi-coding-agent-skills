import path from "node:path";
import { DEFAULT_MODEL } from "./config.ts";
import type { RunPlan, SubagentInput } from "./types.ts";

export function buildRunPlan(input: {
	params: SubagentInput;
	parentCwd: string;
	isProjectTrusted: () => boolean;
	getActiveTools: () => string[];
	getAllTools: () => Array<{ name: string; exposure?: string }>;
}): RunPlan {
	const { params } = input;
	if (params.tools?.some((t) => t.startsWith("+") || t.startsWith("-"))) {
		throw new Error("subagent `tools` entries must be plain tool names (no + or - modifier prefixes).");
	}
	const cwd = params.cwd ? path.resolve(input.parentCwd, params.cwd) : input.parentCwd;
	const model = params.model?.trim() || DEFAULT_MODEL;
	// Omit --thinking unless explicitly requested so pi applies modelThinkingLevels from settings.json.
	const thinking = params.thinking;
	const activeTools = input.getActiveTools();
	const defaultTools = [
		...input
			.getAllTools()
			.filter((t) => activeTools.includes(t.name) || t.exposure === "codemode" || t.exposure === "deferred")
			.map((t) => t.name),
		"codemode", // ensure codemode is enabled in subagents by default
	];
	const tools = [...new Set((params.tools ?? defaultTools).filter(Boolean))].filter((t) => t !== "subagent");

	// By default pi keeps MCP tools even with --tools; exclude them when an explicit
	// allowlist asks for no MCP tools. Default inheritance keeps MCP tools available.
	const excludeMcp = params.tools !== undefined && !tools.some((t) => t.startsWith("mcp__"));
	const excludeTools = excludeMcp ? "subagent,mcp__*" : "subagent";

	const args = ["--mode", "json", "-p", "--no-session", "--exclude-tools", excludeTools];
	if (model) args.push("--model", model);
	if (thinking) args.push("--thinking", thinking);
	if (tools.length > 0) args.push("--tools", tools.join(","));
	else if (params.tools) args.push("--no-tools"); // explicit empty allowlist: no tools, not defaults
	if (params.systemPrompt?.trim()) args.push("--append-system-prompt", params.systemPrompt);
	// Only extend the parent's project trust to cwds inside the parent project.
	const relCwd = path.relative(input.parentCwd, cwd);
	if (input.isProjectTrusted() && relCwd !== ".." && !relCwd.startsWith(`..${path.sep}`) && !path.isAbsolute(relCwd)) {
		args.push("--approve");
	}

	return { cwd, model, thinking, tools, excludeTools, args };
}
