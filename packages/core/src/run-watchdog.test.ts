import { describe, expect, test } from "bun:test";
import { RunWatchdog, type RunProgress } from "./run-watchdog.ts";

function tool(output: string, status: "done" | "running" = "done", toolName = "workspace_spawn") {
	return {
		argumentsText: undefined,
		callId: "synthetic-call",
		output,
		status,
		toolName,
	};
}

describe("run watchdog", () => {
	test("emits a single passive typing pulse before visible output", async () => {
		const progress: RunProgress[] = [];
		const watchdog = new RunWatchdog({
			notify: async (_conversationId, _requestId, _toolNames, event) => {
				progress.push(event);
				return true;
			},
			typingDelayMs: 5,
		});
		try {
			watchdog.start("synthetic-chat", "synthetic-request");
			await Bun.sleep(25);
			expect(progress).toEqual([{ kind: "typing" }]);
		} finally {
			watchdog.stopAll();
		}
	});

	test("latches delegation state and suppresses typing without emitting synthetic messages", async () => {
		const progress: RunProgress[] = [];
		const watchdog = new RunWatchdog({
			notify: async (_conversationId, _requestId, _toolNames, event) => {
				progress.push(event);
				return true;
			},
			typingDelayMs: 10,
		});
		try {
			watchdog.start("synthetic-chat", "synthetic-request");
			watchdog.observe(
				"synthetic-chat",
				[tool(JSON.stringify({ sessionId: "synthetic-workspace", status: "spawned" }))],
				false,
			);
			await Bun.sleep(25);
			expect(watchdog.isDelegated("synthetic-chat")).toBe(true);
			expect(progress).toHaveLength(0);
		} finally {
			watchdog.stopAll();
		}
	});

	test("suppresses typing after visible output and ignores failed spawn results", async () => {
		const progress: RunProgress[] = [];
		const watchdog = new RunWatchdog({
			notify: async (_conversationId, _requestId, _toolNames, event) => {
				progress.push(event);
				return true;
			},
			typingDelayMs: 5,
		});
		try {
			watchdog.start("synthetic-chat", "synthetic-request");
			watchdog.observe("synthetic-chat", [tool("synthetic tool error")], true);
			await Bun.sleep(20);
			expect(watchdog.isDelegated("synthetic-chat")).toBe(false);
			expect(progress).toHaveLength(0);
		} finally {
			watchdog.stopAll();
		}
	});

	test("preserves an active watchdog when a joined turn starts", async () => {
		const seenRequestIds: string[] = [];
		const watchdog = new RunWatchdog({
			notify: async (_conversationId, requestId) => {
				seenRequestIds.push(requestId);
				return true;
			},
			typingDelayMs: 5,
		});
		try {
			watchdog.start("synthetic-chat", "original-request");
			watchdog.start("synthetic-chat", "joined-request", true);
			await Bun.sleep(20);
			expect(seenRequestIds).toEqual(["original-request"]);
		} finally {
			watchdog.stopAll();
		}
	});

	test("excludes silent background tools from active tool names reported with typing", async () => {
		const seenTools: Array<readonly string[]> = [];
		const watchdog = new RunWatchdog({
			notify: async (_conversationId, _requestId, toolNames) => {
				seenTools.push(toolNames);
				return true;
			},
			typingDelayMs: 10,
		});
		try {
			watchdog.start("synthetic-chat", "req-1");
			watchdog.observe(
				"synthetic-chat",
				[tool("", "running", "mem_grep"), tool("", "running", "web_search")],
				false,
			);
			await Bun.sleep(25);
			expect(seenTools).toEqual([["web_search"]]);
		} finally {
			watchdog.stopAll();
		}
	});
});
