import { describe, expect, test } from "bun:test";
import { EventType, toolDefinition } from "@tanstack/ai";
import { fakeText } from "@tanstack/ai/testing";
import { memoryPersistence } from "@tanstack/ai-persistence";
import type { MessageEnvelope } from "@tsukaima/contracts";
import { z } from "zod";
import { TanStackConversationHost } from "./harness/index.ts";
import type { ConversationAnswer } from "./harness/chat-host-types.ts";
import { createRunProgressObserver } from "./harness/run-progress.ts";
import { createFakeModel, createSlowStreamingModel } from "./model.ts";
import type { RunProgress } from "./run-watchdog.ts";

function envelope(id: string): MessageEnvelope {
	return {
		channelId: "synthetic-test",
		channelKind: "onebot-v11",
		conversationKey: { kind: "private", peerId: "synthetic-user" },
		id,
		mentions: [],
		parts: [{ text: "synthetic long task", type: "text" }],
		sender: {
			displayName: "Synthetic user",
			id: "synthetic-user",
			platformId: "synthetic-user",
		},
		source: { messageId: id, timestampMs: Date.now() },
	};
}

async function waitFor<T>(read: () => T | undefined, timeoutMs = 3_000): Promise<T> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		const value = read();
		if (value !== undefined) return value;
		await Bun.sleep(10);
	}
	throw new Error("Timed out waiting for condition");
}

async function submit(host: TanStackConversationHost, conversationId: string, id: string) {
	await host.append({
		conversationId,
		envelope: envelope(id),
		forceSubmit: true,
		submittedAtMs: Date.now(),
	});
}

describe("long-running chat feedback", () => {
	test("latches a real spawn result after the live run is removed", async () => {
		const progress: RunProgress[] = [];
		const run = { currentCallText: "", kind: "chat" as const, tools: new Map() };
		let active: typeof run | undefined = run;
		const observer = createRunProgressObserver({
			activeRun: () => active,
			options: {
				onProgress: async (event) => {
					progress.push(event.progress);
					return true;
				},
			},
		});
		try {
			observer.start("synthetic-chat", "synthetic-request", false);
			await observer.result("synthetic-chat", run, "workspace_spawn", {
				output: [
					{
						text: JSON.stringify({ sessionId: "synthetic-workspace", status: "spawned" }),
						type: "text",
					},
				],
			});
			expect(progress).toEqual([{ kind: "delegated", sessionId: "synthetic-workspace" }]);
			active = undefined;
			expect(await observer.failure("synthetic-chat", "chat", undefined)).toBe(true);
		} finally {
			observer.stop();
		}
	});

	test("reports a silent slow model without delaying its final answer", async () => {
		const adapter = fakeText({ model: "synthetic-slow" });
		let release!: () => void;
		let started!: () => void;
		const gate = new Promise<void>((resolve) => (release = resolve));
		const running = new Promise<void>((resolve) => (started = resolve));
		adapter.setResponses([
			async () => {
				started();
				await gate;
				return { text: "synthetic slow answer" };
			},
		]);
		const progress: RunProgress[] = [];
		const answers: ConversationAnswer[] = [];
		const host = new TanStackConversationHost({
			adapter,
			onAnswer: (answer) => {
				answers.push(answer);
			},
			onProgress: async (event) => {
				progress.push(event.progress);
				return true;
			},
			persistence: memoryPersistence(),
			progressNoticeMs: 20,
		});
		try {
			const conversationId = await host.createConversation();
			await submit(host, conversationId, "slow-model");
			await running;
			await waitFor(() => progress.find((event) => event.kind === "working"));
			expect(progress).toEqual([
				{ kind: "typing" },
				{ hasNonSilentTool: false, kind: "working", milestone: expect.stringMatching(/^idle:/) },
			]);
			release();
			expect((await waitFor(() => answers[0])).text).toBe("synthetic slow answer");
		} finally {
			release();
			await host.close();
		}
	});

	test("keeps fast replies, background turns, and explicit cancellation quiet", async () => {
		const progress: RunProgress[] = [];
		const failures: string[] = [];
		const answers: ConversationAnswer[] = [];
		const host = new TanStackConversationHost({
			model: createFakeModel({ responses: ["fast answer", ""] }),
			onAnswer: (answer) => {
				answers.push(answer);
			},
			onProgress: async (event) => {
				progress.push(event.progress);
				return true;
			},
			onTurnUnanswered: (event) => {
				failures.push(event.reason);
			},
			persistence: memoryPersistence(),
			progressNoticeMs: 15,
		});
		try {
			const conversationId = await host.createConversation();
			await submit(host, conversationId, "fast-model");
			await waitFor(() => answers[0]);
			const background = await host.runBackgroundTurn({
				conversationId,
				kind: "proactive",
				prompt: "synthetic silent background task",
			});
			expect(background.text).toBe("");
			await Bun.sleep(30);
			expect(progress).toHaveLength(0);
			expect(failures).toHaveLength(0);
		} finally {
			await host.close();
		}

		const cancelledProgress: RunProgress[] = [];
		const cancelledFailures: string[] = [];
		const cancelled = new TanStackConversationHost({
			model: createSlowStreamingModel(["cancelled answer"], { delayMs: 100 }),
			onProgress: async (event) => {
				cancelledProgress.push(event.progress);
				return true;
			},
			onTurnUnanswered: (event) => {
				cancelledFailures.push(event.reason);
			},
			persistence: memoryPersistence(),
			progressNoticeMs: 10,
		});
		try {
			const conversationId = await cancelled.createConversation();
			await submit(cancelled, conversationId, "cancelled-model");
			await cancelled.abortConversation(conversationId);
			await Bun.sleep(30);
			expect(cancelledProgress).toHaveLength(0);
			expect(cancelledFailures).toHaveLength(0);
		} finally {
			await cancelled.close();
		}
	});

	test("acknowledges only a successful delegation and does not add an empty-answer failure", async () => {
		const spawn = toolDefinition({
			description: "Spawn a synthetic governed workspace",
			inputSchema: z.object({ goal: z.string() }),
			name: "workspace_spawn",
		}).server(async () => ({
			output: [
				{
					text: JSON.stringify({ sessionId: "synthetic-workspace", status: "spawned" }),
					type: "text",
				},
			],
		}));
		const adapter = fakeText({ model: "synthetic-delegation" });
		adapter.setResponses([
			{ toolCalls: [{ input: { goal: "synthetic goal" }, name: "workspace_spawn" }] },
			{ text: "" },
		]);
		const progress: RunProgress[] = [];
		const failures: string[] = [];
		const host = new TanStackConversationHost({
			adapter,
			onProgress: async (event) => {
				progress.push(event.progress);
				return true;
			},
			onTurnUnanswered: (event) => {
				failures.push(event.reason);
			},
			persistence: memoryPersistence(),
			progressNoticeMs: 10_000,
			toolRegistrations: [{ name: "workspace_spawn", surface: "chat", tool: spawn }],
		});
		try {
			const conversationId = await host.createConversation();
			await submit(host, conversationId, "delegated-model");
			await waitFor(() => progress[0]);
			expect(progress).toEqual([{ kind: "delegated", sessionId: "synthetic-workspace" }]);
			await Bun.sleep(30);
			expect(failures).toHaveLength(0);
		} finally {
			await host.close();
		}
	});

	test("reports empty and failed chat answers once, without narrating tool errors as delegations", async () => {
		const failures: Array<{ readonly kind: string; readonly reason: string }> = [];
		const progress: RunProgress[] = [];
		const empty = new TanStackConversationHost({
			model: createFakeModel({ responses: [""] }),
			onProgress: async (event) => {
				progress.push(event.progress);
				return true;
			},
			onTurnUnanswered: (event) => {
				failures.push(event);
			},
			persistence: memoryPersistence(),
		});
		try {
			const conversationId = await empty.createConversation();
			await submit(empty, conversationId, "empty-model");
			await waitFor(() => failures[0]);
			expect(failures).toEqual([
				expect.objectContaining({ kind: "chat", reason: "answer_has_no_text" }),
			]);
			expect(progress).toHaveLength(0);
		} finally {
			await empty.close();
		}

		const adapter = fakeText({ model: "synthetic-error" });
		adapter.setResponses([
			async () => {
				throw new Error("synthetic provider failure");
			},
		]);
		const failed = new TanStackConversationHost({
			adapter,
			onProgress: async () => false,
			onTurnUnanswered: (event) => {
				failures.push(event);
			},
			persistence: memoryPersistence(),
		});
		try {
			const conversationId = await failed.createConversation();
			await submit(failed, conversationId, "failed-model");
			await waitFor(() => failures[1]);
			expect(failures[1]?.kind).toBe("chat");
			expect(failures[1]?.reason).toContain("synthetic provider failure");
		} finally {
			await failed.close();
		}
	});
});

test("does not report a later model failure after a successful delegation", async () => {
	const spawn = toolDefinition({
		description: "Spawn a synthetic governed workspace",
		inputSchema: z.object({ goal: z.string() }),
		name: "workspace_spawn",
	}).server(async () =>
		JSON.stringify({ sessionId: "synthetic-workspace-error", status: "spawned" }),
	);
	const adapter = fakeText({ model: "synthetic-delegation-error" });
	adapter.setResponses([
		{ toolCalls: [{ input: { goal: "synthetic goal" }, name: "workspace_spawn" }] },
		async () => {
			throw new Error("synthetic later model failure");
		},
	]);
	const failures: string[] = [];
	const progress: RunProgress[] = [];
	const host = new TanStackConversationHost({
		adapter,
		onProgress: async (event) => {
			progress.push(event.progress);
			return true;
		},
		onTurnUnanswered: (event) => {
			failures.push(event.reason);
		},
		persistence: memoryPersistence(),
		progressNoticeMs: 10_000,
		toolRegistrations: [{ name: "workspace_spawn", surface: "chat", tool: spawn }],
	});
	try {
		const conversationId = await host.createConversation();
		await submit(host, conversationId, "delegated-error-model");
		await waitFor(() => progress[0]);
		await Bun.sleep(30);
		expect(progress).toEqual([{ kind: "delegated", sessionId: "synthetic-workspace-error" }]);
		expect(failures).toHaveLength(0);
	} finally {
		await host.close();
	}
});

test("keeps failed spawns silent and suppresses generic notices after visible output", async () => {
	const failedSpawn = toolDefinition({
		description: "Fail a synthetic workspace spawn",
		inputSchema: z.object({ goal: z.string() }),
		name: "workspace_spawn",
	}).server(async () => {
		throw new Error("synthetic spawn denied");
	});
	const failedAdapter = fakeText({ model: "synthetic-failed-spawn" });
	failedAdapter.setResponses([
		{ toolCalls: [{ input: { goal: "synthetic goal" }, name: "workspace_spawn" }] },
		{ text: "" },
	]);
	const failures: string[] = [];
	const progress: RunProgress[] = [];
	const failed = new TanStackConversationHost({
		adapter: failedAdapter,
		onProgress: async (event) => {
			progress.push(event.progress);
			return true;
		},
		onTurnUnanswered: (event) => {
			failures.push(event.reason);
		},
		persistence: memoryPersistence(),
		progressNoticeMs: 10,
		toolRegistrations: [{ name: "workspace_spawn", surface: "chat", tool: failedSpawn }],
	});
	try {
		const conversationId = await failed.createConversation();
		await submit(failed, conversationId, "failed-spawn");
		await waitFor(() => failures[0]);
		expect(progress.some((event) => event.kind === "delegated")).toBe(false);
	} finally {
		await failed.close();
	}

	let releaseTool!: () => void;
	const toolGate = new Promise<void>((resolve) => (releaseTool = resolve));
	let toolStarted!: () => void;
	const toolRunning = new Promise<void>((resolve) => (toolStarted = resolve));
	const longTool = toolDefinition({
		description: "Run a synthetic long tool",
		inputSchema: z.object({}),
		name: "synthetic_long_tool",
	}).server(async () => {
		toolStarted();
		await toolGate;
		return "synthetic tool result";
	});
	const visibleAdapter = fakeText({ model: "synthetic-visible-output" });
	visibleAdapter.setResponses([
		{
			text: "I am checking this now.",
			toolCalls: [{ input: {}, name: "synthetic_long_tool" }],
		},
		{ text: "synthetic tool finished" },
	]);
	const visible = new TanStackConversationHost({
		adapter: visibleAdapter,
		onProgress: async (event) => {
			progress.push(event.progress);
			return true;
		},
		persistence: memoryPersistence(),
		progressNoticeMs: 10,
		toolRegistrations: [{ name: "synthetic_long_tool", surface: "chat", tool: longTool }],
	});
	try {
		const conversationId = await visible.createConversation();
		await submit(visible, conversationId, "visible-output");
		await toolRunning;
		await Bun.sleep(30);
		expect(progress).toHaveLength(0);
		releaseTool();
	} finally {
		releaseTool();
		await visible.close();
	}
});

test("suppresses working notices once text chunks start streaming", async () => {
	const progress: RunProgress[] = [];
	const answers: ConversationAnswer[] = [];
	const adapter = fakeText({ model: "synthetic-stream" });
	adapter.setResponses([{ text: "first part " }]);
	let firstChunkSent!: () => void;
	const firstChunkSeen = new Promise<void>((resolve) => (firstChunkSent = resolve));
	let releaseSecondChunk!: () => void;
	const secondChunkGate = new Promise<void>((resolve) => (releaseSecondChunk = resolve));
	const baseChatStream = adapter.chatStream.bind(adapter);
	adapter.chatStream = async function* (options) {
		let streamed = false;
		for await (const chunk of baseChatStream(options)) {
			if (chunk.type === EventType.TEXT_MESSAGE_CONTENT) {
				if (streamed) continue;
				streamed = true;
				yield { ...chunk, content: "first part ", delta: "first part " };
				firstChunkSent();
				await secondChunkGate;
				yield { ...chunk, content: "first part second part", delta: "second part" };
				continue;
			}
			yield chunk;
		}
	};
	const host = new TanStackConversationHost({
		adapter,
		onAnswer: (answer) => {
			answers.push(answer);
		},
		onProgress: async (event) => {
			progress.push(event.progress);
			return true;
		},
		persistence: memoryPersistence(),
		progressNoticeMs: 15,
	});
	try {
		const conversationId = await host.createConversation();
		await submit(host, conversationId, "slow-streaming");
		await firstChunkSeen;
		await Bun.sleep(40);
		expect(progress).toHaveLength(0);
		releaseSecondChunk();
		expect((await waitFor(() => answers[0])).text).toBe("first part second part");
		expect(progress).toHaveLength(0);
	} finally {
		releaseSecondChunk();
		await host.close();
	}
});
