import { describe, expect, test } from "bun:test";
import { RunWatchdog, type RunProgress } from "./run-watchdog.ts";

function tool(output: string, status: "done" | "running" = "done") {
	return {
		argumentsText: undefined,
		callId: "synthetic-call",
		output,
		status,
		toolName: "workspace_spawn",
	};
}

describe("run watchdog", () => {
	test("retries a failed working notice after the initial delay", async () => {
		const progress: RunProgress[] = [];
		const watchdog = new RunWatchdog({
			delayMs: 5,
			notify: async (_conversationId, _requestId, _toolNames, event) => {
				progress.push(event);
				return progress.length > 1;
			},
		});
		try {
			watchdog.start("synthetic-chat", "synthetic-request");
			await Bun.sleep(30);
			expect(progress.length).toBeGreaterThanOrEqual(2);
		} finally {
			watchdog.stopAll();
		}
	});

	test("does not let an in-flight working notice replace a delegated acknowledgement", async () => {
		const progress: RunProgress[] = [];
		let releaseWorking!: () => void;
		const workingGate = new Promise<void>((resolve) => (releaseWorking = resolve));
		const watchdog = new RunWatchdog({
			delayMs: 1,
			notify: async (_conversationId, _requestId, _toolNames, event) => {
				if (event.kind === "working") await workingGate;
				progress.push(event);
				return true;
			},
		});
		try {
			watchdog.start("synthetic-chat", "synthetic-request");
			await Bun.sleep(5);
			watchdog.observe(
				"synthetic-chat",
				[tool(JSON.stringify({ sessionId: "synthetic-workspace", status: "spawned" }))],
				false,
			);
			releaseWorking();
			await Bun.sleep(10);
			expect(progress.at(-1)).toEqual({
				kind: "delegated",
				sessionId: "synthetic-workspace",
			});
		} finally {
			releaseWorking();
			watchdog.stopAll();
		}
	});

	test("suppresses reminders after visible output and ignores failed spawn results", async () => {
		const progress: RunProgress[] = [];
		const watchdog = new RunWatchdog({
			delayMs: 2,
			notify: async (_conversationId, _requestId, _toolNames, event) => {
				progress.push(event);
				return true;
			},
		});
		try {
			watchdog.start("synthetic-chat", "synthetic-request");
			watchdog.observe("synthetic-chat", [tool("synthetic tool error")], true);
			await Bun.sleep(10);
			expect(progress).toHaveLength(0);
		} finally {
			watchdog.stopAll();
		}
	});

	test("preserves a watchdog while a joined turn starts", async () => {
		const progress: RunProgress[] = [];
		const watchdog = new RunWatchdog({
			delayMs: 2,
			notify: async (_conversationId, requestId, _toolNames, event) => {
				progress.push(event);
				expect(requestId).toBe("original-request");
				return true;
			},
		});
		try {
			watchdog.start("synthetic-chat", "original-request");
			watchdog.start("synthetic-chat", "joined-request", true);
			await Bun.sleep(10);
			expect(progress[0]?.kind).toBe("working");
		} finally {
			watchdog.stopAll();
		}
	});

	test("delivers at most one working notice per turn and caps failed retries", async () => {
		const delivered: RunProgress[] = [];
		const once = new RunWatchdog({
			delayMs: 5,
			intervalMs: 5,
			notify: async (_conversationId, _requestId, _toolNames, event) => {
				delivered.push(event);
				return true;
			},
		});
		try {
			once.start("synthetic-chat", "synthetic-request");
			await Bun.sleep(35);
			expect(delivered).toHaveLength(1);
		} finally {
			once.stopAll();
		}

		const failed: RunProgress[] = [];
		const bounded = new RunWatchdog({
			delayMs: 5,
			notify: async (_conversationId, _requestId, _toolNames, event) => {
				failed.push(event);
				return false;
			},
		});
		try {
			bounded.start("synthetic-chat", "synthetic-request");
			await Bun.sleep(35);
			expect(failed).toHaveLength(2);
		} finally {
			bounded.stopAll();
		}
	});

	test("emits typing before working and ignores silent background tools", async () => {
		const events: Array<{ readonly progress: RunProgress; readonly toolNames: readonly string[] }> =
			[];
		const watchdog = new RunWatchdog({
			delayMs: 25,
			thinkingDelayMs: 60,
			typingDelayMs: 8,
			notify: async (_conversationId, _requestId, toolNames, progress) => {
				events.push({ progress, toolNames });
				return true;
			},
		});
		try {
			watchdog.start("synthetic-chat", "req-1");
			watchdog.observe(
				"synthetic-chat",
				[
					{
						argumentsText: undefined,
						callId: "c1",
						output: undefined,
						status: "running",
						toolName: "mem_grep",
					},
				],
				false,
			);
			await Bun.sleep(15);
			expect(events.map((e) => e.progress.kind)).toEqual(["typing"]);
			// Silent tool should NOT accelerate from thinkingDelayMs (60ms) to delayMs (25ms).
			await Bun.sleep(20);
			expect(events.map((e) => e.progress.kind)).toEqual(["typing"]);
			// Starting a non-silent tool accelerates to delayMs (already elapsed > 25ms).
			watchdog.observe(
				"synthetic-chat",
				[
					{
						argumentsText: undefined,
						callId: "c1",
						output: undefined,
						status: "done",
						toolName: "mem_grep",
					},
					{
						argumentsText: undefined,
						callId: "c2",
						output: undefined,
						status: "running",
						toolName: "web_search",
					},
				],
				false,
			);
			await Bun.sleep(15);
			const working = events.find((e) => e.progress.kind === "working");
			expect(working?.toolNames).toEqual(["web_search"]);
			expect(working?.progress).toEqual({
				hasNonSilentTool: true,
				kind: "working",
				milestone: expect.stringMatching(/^idle:/),
			});
		} finally {
			watchdog.stopAll();
		}
	});
});
