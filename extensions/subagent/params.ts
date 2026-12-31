import { StringEnum } from "@earendil-works/pi-ai";
import { Type } from "typebox";
import { DEFAULT_MODEL, THINKING_LEVELS } from "./config.ts";

export const SubagentParams = Type.Object({
	task: Type.String({
		description:
			"Self-contained task prompt. The subagent shares no conversation history with you, so include all relevant context, file paths, constraints, and what it should report back.",
	}),
	tools: Type.Optional(
		Type.Array(Type.String(), {
			description:
				'Tool allowlist (e.g. ["read", "grep"] for read-only recon). Defaults to your active tools plus codemode and codemode-reachable tools.',
		}),
	),
	model: Type.Optional(
		Type.String({
			description: `Model for this one subagent run only ("provider/model-id" or a model id like "kimi-k3.2-flash"). Defaults to ${DEFAULT_MODEL}. Whenever the user names a model for a subagent task, pass it here.`,
		}),
	),
	thinking: Type.Optional(StringEnum(THINKING_LEVELS, { description: "Thinking level override." })),
	cwd: Type.Optional(Type.String({ description: "Working directory for the subagent. Defaults to session cwd." })),
	systemPrompt: Type.Optional(
		Type.String({ description: "Extra system-prompt instructions appended to pi's default coding prompt." }),
	),
});
