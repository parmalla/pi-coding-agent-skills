import { spawn } from "node:child_process";

let input = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk) => {
	input += chunk;
});
process.stdin.on("end", () => {
	const scenario = input.trim().replace(/^scenario:/, "");
	run(scenario);
});

function usage(inputTokens = 10, outputTokens = 5) {
	return {
		input: inputTokens,
		output: outputTokens,
		cacheRead: 0,
		cacheWrite: 0,
		totalTokens: inputTokens + outputTokens,
		cost: { input: 0.001, output: 0.001, cacheRead: 0, cacheWrite: 0, total: 0.002 },
	};
}

function assistant(text, stopReason = "stop", extra = {}) {
	return {
		role: "assistant",
		content: text ? [{ type: "text", text }] : [],
		stopReason,
		usage: usage(),
		timestamp: Date.now(),
		...extra,
	};
}

function send(obj) {
	process.stdout.write(JSON.stringify(obj) + "\n");
}

function run(scenario) {
	if (scenario === "complete") {
		send({ type: "tool_execution_start", toolCallId: "t1", toolName: "bash", args: { command: "printf ok" } });
		send({ type: "tool_execution_end", toolCallId: "t1", toolName: "bash", isError: false, durationMs: 12, result: { content: [{ type: "text", text: "ok" }] } });
		send({ type: "message_end", message: assistant("earlier preamble", "toolUse", { provider: "fake", model: "model-a", responseModel: "model-a-actual" }) });
		send({ type: "message_end", message: { role: "toolResult", toolCallId: "nested", toolName: "codemode", content: [], usage: usage(40, 6) } });
		send({ type: "message_end", message: assistant("FINAL REPORT ✓", "stop", { provider: "fake", model: "model-x", responseModel: "model-x-actual" }) });
		send({ type: "agent_settled", aborted: false });
		// Deliberately omit the final newline: settlement must flush StringDecoder + buffer.
		process.stdout.write(JSON.stringify({ type: "message_end", message: assistant("TRAILING REPORT WITHOUT LF", "stop", { provider: "fake", model: "model-x", responseModel: "model-x-actual" }) }));
		setTimeout(() => process.exit(0), 20);
		return;
	}

	if (scenario === "codemode") {
		send({ type: "tool_execution_start", toolCallId: "cm", toolName: "codemode", args: { code: "await tools.bash({command:'echo hi'});" } });
		send({ type: "tool_execution_start", toolCallId: "cm/1", toolName: "bash", parentToolCallId: "cm", args: { command: "echo hi" } });
		send({
			type: "tool_execution_update",
			toolCallId: "cm",
			partialResult: {
				details: {
					calls: [
						{ id: "cm/1", name: "bash", status: "running" },
						{ id: "cm/models.1", name: "models.classify", status: "running", args: "pick a" },
					],
				},
			},
		});
		send({
			type: "tool_execution_end",
			toolCallId: "cm",
			toolName: "codemode",
			isError: false,
			durationMs: 50,
			result: {
				content: [],
				details: {
					calls: [
						{ id: "cm/1", name: "bash", status: "ok", durationMs: 12 },
						{ id: "cm/models.1", name: "models.classify", status: "ok", durationMs: 30, args: "pick a" },
						{ id: "cm/never-ended", name: "read", status: "running", args: '{"path":"x.ts"}' },
					],
				},
			},
		});
		send({ type: "message_end", message: assistant("codemode report") });
		setTimeout(() => process.exit(0), 20);
		return;
	}

	if (scenario === "utf8-fail") {
		const head = Buffer.from("café ", "utf8");
		const rocket = Buffer.from("🚀", "utf8");
		const tail = Buffer.from(" failure\n", "utf8");
		process.stderr.write(Buffer.concat([head, rocket.subarray(0, 1)]));
		setTimeout(() => process.stderr.write(rocket.subarray(1, 3)), 10);
		setTimeout(() => {
			process.stderr.write(Buffer.concat([rocket.subarray(3), tail]));
			send({ type: "message_end", message: assistant("stale earlier answer") });
			send({ type: "message_end", message: assistant("", "error", { errorMessage: "provider exploded" }) });
			process.exit(1);
		}, 25);
		return;
	}

	if (scenario === "abort-ignore") {
		process.on("SIGTERM", () => {});
		process.on("SIGINT", () => {});
		send({ type: "message_end", message: assistant("working before abort", "toolUse") });
		setInterval(() => {}, 1000);
		return;
	}

	if (scenario === "late-abort") {
		const grandchild = spawn(process.execPath, ["-e", "setTimeout(() => {}, 1200)"], {
			detached: true,
			stdio: ["ignore", 1, 2],
		});
		grandchild.unref();
		send({ type: "message_end", message: assistant("DONE BEFORE EXIT") });
		process.stderr.write("EXITING\n");
		setTimeout(() => process.exit(0), 20);
		return;
	}

	if (scenario === "big-report" || scenario === "big-error") {
		const big = "R".repeat(65_000);
		send({
			type: "message_end",
			message:
				scenario === "big-report"
					? assistant(big)
					: assistant(big, "error", { errorMessage: "failed after large output" }),
		});
		setTimeout(() => process.exit(scenario === "big-report" ? 0 : 1), 20);
		return;
	}

	if (scenario === "self-signal") {
		setTimeout(() => process.kill(process.pid, "SIGTERM"), 30);
		setInterval(() => {}, 1000);
		return;
	}

	if (scenario === "burst-tools") {
		for (let i = 0; i < 25; i++) {
			send({ type: "tool_execution_start", toolCallId: `b${i}`, toolName: "read", args: { path: `f${i}.ts` } });
		}
		send({ type: "message_end", message: assistant("burst complete") });
		setTimeout(() => process.exit(0), 180);
		return;
	}

	if (scenario === "child-aborted") {
		send({ type: "message_end", message: assistant("", "aborted", { errorMessage: "user stopped child" }) });
		send({ type: "agent_settled", aborted: true });
		setTimeout(() => process.exit(0), 20);
		return;
	}

	process.stderr.write(`unknown scenario: ${scenario}\n`);
	process.exit(2);
}
