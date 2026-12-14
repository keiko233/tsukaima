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
});
