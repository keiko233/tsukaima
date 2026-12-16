import { describe, expect, test } from "bun:test";
import { toolDefinition } from "@tanstack/ai";
import { fakeText } from "@tanstack/ai/testing";
import { memoryPersistence } from "@tanstack/ai-persistence";
import { defaultConversationPolicy, type ConversationPolicy } from "@tsukaima/contracts";
import { z } from "zod";
import { LURK_MARKER, extractLurkMarker } from "../trigger.ts";
import { TOOL_SEARCH_TOOL_NAME } from "../index.ts";
import { unwrapDurableToolResult } from "./tool-bridge.ts";
import { type ContextPromptProvider } from "../context.ts";
import type { AppendConversationInput, ConversationAnswer } from "./chat-host-types.ts";
import {
	SurfaceIsolationError,
	TanStackConversationHost,
	assertNoCodingToolsOnChatSurface,
	type TsukaimaToolRegistration,
} from "./index.ts";

function makeEnvelope(
	id: string,
	text: string,
	overrides: {
		readonly groupId?: string;
		readonly kind?: "direct" | "group" | "private";
		readonly senderName?: string;
		readonly timestampMs?: number;
	} = {},
): AppendConversationInput["envelope"] {
	const kind = overrides.kind === "private" ? "private" : "group";
	const timestampMs = overrides.timestampMs ?? Date.now();
	return {
		channelId: "test-im",
		channelKind: "onebot-v11",
		conversationKey:
			kind === "private"
				? { kind: "private", peerId: "user-1" }
				: { groupId: overrides.groupId ?? "group-chat-1", kind: "group", peerId: "user-1" },
		id,
		mentions: [],
		parts: [{ text, type: "text" }],
		sender: {
			displayName: overrides.senderName ?? "Alice",
			id: "user-1",
			platformId: "user-1",
		},
		source: { messageId: id, timestampMs },
	} as unknown as AppendConversationInput["envelope"];
}

async function waitFor<T>(
	probe: () => T | undefined | Promise<T | undefined>,
	timeoutMs = 5_000,
): Promise<T> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		const value = await probe();
		if (value !== undefined) return value;
		await Bun.sleep(15);
	}
	throw new Error("Timed out waiting for condition");
}

function makeTestPolicy(overrides: Partial<ConversationPolicy> = {}): ConversationPolicy {
	return {
		...defaultConversationPolicy,
		...overrides,
		pacing: {
			...defaultConversationPolicy.pacing,
			burstMaxMessages: 3,
			burstMaxWaitMs: 80,
			burstSettleMs: 30,
			...overrides.pacing,
		},
	};
}

describe("TanStackConversationHost", () => {
	test("aggregates inbound bursts within activity window and flushes direct mentions immediately", async () => {
		const adapter = fakeText({ model: "fake-chat" });
		adapter.setResponses([
			({ request }) => {
				const last = request.messages.at(-1);
				const content = typeof last?.content === "string" ? last.content : "";
				return { text: `aggregated:${content}` };
			},
			({ request }) => {
				const last = request.messages.at(-1);
				const content = typeof last?.content === "string" ? last.content : "";
				return { text: `direct:${content}` };
			},
		]);

		const answers: ConversationAnswer[] = [];
		const host = new TanStackConversationHost({
			adapter,
			onAnswer: (answer) => {
				answers.push(answer);
			},
		});

		try {
			const convId = await host.createConversation();
			await host.updatePolicy(convId, makeTestPolicy());

			const now = Date.now();
			const first = await host.appendInbound({
				classification: "soft",
				conversationId: convId,
				envelope: makeEnvelope("m-1", "first piece", { timestampMs: now }),
				submittedAtMs: now,
				whenBusy: "follow-up",
			});
			const second = await host.appendInbound({
				classification: "soft",
				conversationId: convId,
				envelope: makeEnvelope("m-2", "second piece", { timestampMs: now + 5 }),
				submittedAtMs: now + 5,
				whenBusy: "follow-up",
			});

			expect(first.deduplicated).toBe(false);
			expect(second.activityId).toBe(first.activityId);

			const firstAnswer = await waitFor(() => answers[0]);
			expect(firstAnswer.text).toContain("first piece");
			expect(firstAnswer.text).toContain("second piece");
			expect(adapter.state.callCount).toBe(1);

			// Direct classification bypasses burst settle immediately
			await host.appendInbound({
				classification: "direct",
				conversationId: convId,
				envelope: makeEnvelope("m-3", "ping right now", { timestampMs: Date.now() }),
				submittedAtMs: Date.now(),
				whenBusy: "steer",
			});

			const secondAnswer = await waitFor(() => answers[1]);
			expect(secondAnswer.text).toContain("ping right now");
			expect(adapter.state.callCount).toBe(2);
		} finally {
			await host.close();
		}
	});

	test("executes chat tools and emits push-based AG-UI streamed lines and narration", async () => {
		const lookupCalls: string[] = [];
		const lookupTool = toolDefinition({
			description: "Look up synthetic weather city status",
			inputSchema: z.object({ city: z.string() }),
			name: "weather_lookup",
		}).server(async (input) => {
			lookupCalls.push(input.city);
			return { summary: `Clear sky in ${input.city}` };
		});

		const adapter = fakeText({ model: "fake-chat" });
		adapter.setResponses([
			{
				text: "Checking that for you now.",
				toolCalls: [{ input: { city: "Harborview" }, name: "weather_lookup" }],
			},
			{
				text: "First streamed line\nSecond final line",
			},
		]);

		const streamedLines: string[] = [];
		const narrations: string[] = [];
		const answers: ConversationAnswer[] = [];

		const host = new TanStackConversationHost({
			adapter,
			onAnswer: (answer) => {
				answers.push(answer);
			},
			onNarration: (narration) => {
				if (narration.kind === "stream-line") {
					streamedLines.push(narration.text);
				} else {
					narrations.push(narration.text);
				}
			},
			readConversationKind: async () => "group",
			toolRegistrations: [{ name: "weather_lookup", surface: "chat", tool: lookupTool }],
		});

		try {
			const convId = await host.createConversation();
			await host.appendInbound({
				classification: "direct",
				conversationId: convId,
				envelope: makeEnvelope("m-tool-1", "weather in Harborview?"),
				submittedAtMs: Date.now(),
			});

			const answer = await waitFor(() => answers[0]);
			expect(lookupCalls).toEqual(["Harborview"]);
			expect(narrations).toEqual(["Checking that for you now."]);
			expect(streamedLines).toEqual(["First streamed line"]);
			expect(answer.text).toBe("First streamed line\nSecond final line");
		} finally {
			await host.close();
		}
	});

	test("discovers lazy tools via tool_search across iterations and honors ToolDescriptionResolver", async () => {
		const secretLookup = toolDefinition({
			description: "Original description for synthetic schedule check",
			inputSchema: z.object({ topic: z.string() }),
			name: "schedule_probe",
		}).server(async (input) => ({ found: input.topic }));

		const seenToolLists: string[][] = [];
		const seenDescriptions = new Map<string, string>();

		const adapter = fakeText({ model: "fake-chat" });
		adapter.setResponses([
			({ request }) => {
				seenToolLists.push((request.tools ?? []).map((tool) => tool.name));
				return {
					toolCalls: [
						{
							input: { query: "schedule", limit: 5 },
							name: TOOL_SEARCH_TOOL_NAME,
						},
					],
				};
			},
			({ request }) => {
				seenToolLists.push((request.tools ?? []).map((tool) => tool.name));
				for (const tool of request.tools ?? []) {
					seenDescriptions.set(tool.name, tool.description);
				}
				return {
					toolCalls: [{ input: { topic: "rollover" }, name: "schedule_probe" }],
				};
			},
			{
				text: "Found rollover info",
			},
		]);

		const answers: ConversationAnswer[] = [];
		const host = new TanStackConversationHost({
			adapter,
			onAnswer: (answer) => {
				answers.push(answer);
			},
			resolveToolDescription: (tool) =>
				tool.name === "schedule_probe" ? "Compressed runtime description" : undefined,
			toolRegistrations: [
				{ lazy: true, name: "schedule_probe", surface: "chat", tool: secretLookup },
			],
		});

		try {
			const convId = await host.createConversation();
			await host.updatePolicy(convId, makeTestPolicy());
			await host.appendInbound({
				classification: "direct",
				conversationId: convId,
				envelope: makeEnvelope("m-lazy-1", "find schedule probe?"),
				submittedAtMs: Date.now(),
			});

			const answer = await waitFor(() => answers[0]);
			expect(answer.text).toBe("Found rollover info");
			expect(seenToolLists[0]).toContain(TOOL_SEARCH_TOOL_NAME);
			expect(seenToolLists[0]).not.toContain("schedule_probe");
			expect(seenToolLists[1]).toContain("schedule_probe");
			expect(seenDescriptions.get("schedule_probe")).toBe("Compressed runtime description");
		} finally {
			await host.close();
		}
	});

	test("enforces strict chat surface isolation against coding execution tools", async () => {
		const bashTool = toolDefinition({
			description: "Run shell command",
			inputSchema: z.object({ cmd: z.string() }),
			name: "bash",
		}).server(async () => ({ ok: true }));

		const codingOnlyTool: TsukaimaToolRegistration = {
			name: "worktree_patch",
			surface: "coding",
			tool: toolDefinition({
				description: "Coding only patch tool",
				inputSchema: z.object({ diff: z.string() }),
				name: "worktree_patch",
			}).server(async () => ({ ok: true })),
		};

		expect(() =>
			assertNoCodingToolsOnChatSurface([{ name: "bash", surface: "both", tool: bashTool }]),
		).toThrow(SurfaceIsolationError);

		expect(
			() =>
				new TanStackConversationHost({
					adapter: fakeText(),
					toolRegistrations: [codingOnlyTool],
				}),
		).toThrow(SurfaceIsolationError);

		// Legacy Extension containing a coding tool is filtered off chat surface cleanly
		const capturedTools: string[][] = [];
		const adapter = fakeText();
		adapter.setResponses([
			({ request }) => {
				capturedTools.push((request.tools ?? []).map((tool) => tool.name));
				return { text: "safe reply" };
			},
		]);

		const answers: ConversationAnswer[] = [];
		const host = new TanStackConversationHost({
			adapter,
			extensions: [
				{
					name: "mixed-ext",
					tools: [
						{
							description: "Read workspace file",
							execute: async () => ({ output: [{ text: "denied", type: "text" }] }),
							name: "read",
							parameters: { properties: {}, type: "object" },
						},
						{
							description: "Coding-surfaced tool",
							execute: async () => ({ output: [{ text: "denied", type: "text" }] }),
							name: "coding_inspect",
							parameters: { properties: {}, type: "object" },
							surface: "coding",
						} as never,
						{
							description: "Safe chat ping",
							execute: async () => ({ output: [{ text: "pong", type: "text" }] }),
							name: "chat_ping",
							parameters: { properties: {}, type: "object" },
						},
					],
				},
			],
			onAnswer: (answer) => {
				answers.push(answer);
			},
		});

		try {
			const convId = await host.createConversation();
			await host.updatePolicy(convId, makeTestPolicy());
			await host.appendInbound({
				classification: "direct",
				conversationId: convId,
				envelope: makeEnvelope("m-iso-1", "hello?"),
				submittedAtMs: Date.now(),
			});
			await waitFor(() => answers[0]);
			expect(capturedTools[0]).toContain("chat_ping");
			expect(capturedTools[0]).not.toContain("read");
			expect(capturedTools[0]).not.toContain("coding_inspect");
			expect(host.modelToolNamesNotForSurface("chat")).toContain("coding_inspect");
		} finally {
			await host.close();
		}
	});

	test("supports busy arbitration for follow-up, steer, and interrupt", async () => {
		const adapter = fakeText({ model: "fake-chat" });
		let firstCallStartedResolve!: () => void;
		const firstCallStarted = new Promise<void>((resolve) => {
			firstCallStartedResolve = resolve;
		});
		let allowFirstCallFinishResolve!: () => void;
		const allowFirstCallFinish = new Promise<void>((resolve) => {
			allowFirstCallFinishResolve = resolve;
		});

		const seenPrompts: string[] = [];
		adapter.setResponses([
			async ({ request }) => {
				seenPrompts.push(
					typeof request.messages.at(-1)?.content === "string"
						? (request.messages.at(-1)?.content as string)
						: "",
				);
				firstCallStartedResolve();
				await allowFirstCallFinish;
				return { text: "first turn done" };
			},
			({ request }) => {
				seenPrompts.push(
					typeof request.messages.at(-1)?.content === "string"
						? (request.messages.at(-1)?.content as string)
						: "",
				);
				return { text: "follow-up turn done" };
			},
		]);

		const answers: ConversationAnswer[] = [];
		const host = new TanStackConversationHost({
			adapter,
			onAnswer: (answer) => {
				answers.push(answer);
			},
		});

		try {
			const convId = await host.createConversation();
			await host.updatePolicy(
				convId,
				makeTestPolicy({
					sidechat: { ...defaultConversationPolicy.sidechat, enabled: false },
				}),
			);
			await host.appendInbound({
				classification: "direct",
				conversationId: convId,
				envelope: makeEnvelope("m-busy-1", "initial question?"),
				submittedAtMs: Date.now(),
				whenBusy: "follow-up",
			});

			await firstCallStarted;
			await host.appendInbound({
				classification: "direct",
				conversationId: convId,
				envelope: makeEnvelope("m-busy-2", "follow-up question?"),
				submittedAtMs: Date.now(),
				whenBusy: "follow-up",
			});

			allowFirstCallFinishResolve();
			await waitFor(() => (answers.length >= 2 ? true : undefined));
			expect(answers.map((a) => a.text)).toEqual(["first turn done", "follow-up turn done"]);
			expect(seenPrompts[1]).toContain("follow-up question");
		} finally {
			await host.close();
		}

		// Verify interrupt cancels active turn and restarts with new input
		const intAdapter = fakeText({ model: "fake-int" });
		let startedInt!: () => void;
		const intStartedPromise = new Promise<void>((resolve) => {
			startedInt = resolve;
		});
		intAdapter.setResponses([
			async ({ request }) => {
				startedInt();
				await new Promise<void>((resolve) => {
					const signal =
						request.request instanceof Request ? request.request.signal : request.request?.signal;
					const sig = signal ?? request.abortController?.signal;
					if (sig?.aborted) {
						resolve();
						return;
					}
					sig?.addEventListener("abort", () => resolve(), { once: true });
					setTimeout(resolve, 2_000);
				});
				return { text: "aborted turn" };
			},
			({ request }) => {
				const last = request.messages.at(-1);
				return {
					text: `interrupted-resumed:${typeof last?.content === "string" ? last.content : ""}`,
				};
			},
		]);

		const intAnswers: ConversationAnswer[] = [];
		const interruptedEvents: string[] = [];
		const intHost = new TanStackConversationHost({
			adapter: intAdapter,
			busyArbiter: () => ({ confidence: 1, decision: "interrupt" }),
			onAnswer: (answer) => {
				intAnswers.push(answer);
			},
			onRunInterrupted: (event) => {
				interruptedEvents.push(event.conversationId);
			},
		});

		try {
			const convId = await intHost.createConversation();
			await intHost.updatePolicy(
				convId,
				makeTestPolicy({
					sidechat: { ...defaultConversationPolicy.sidechat, enabled: true, minRunAgeMs: 0 },
				}),
			);
			await intHost.appendInbound({
				classification: "direct",
				conversationId: convId,
				envelope: makeEnvelope("m-int-1", "slow task?"),
				submittedAtMs: Date.now(),
			});
			await intStartedPromise;

			await intHost.appendInbound({
				classification: "direct",
				conversationId: convId,
				envelope: makeEnvelope("m-int-2", "stop and do this instead!"),
				submittedAtMs: Date.now(),
			});

			const resumed = await waitFor(() =>
				intAnswers.find((answer) => answer.text.startsWith("interrupted-resumed:")),
			);
			expect(interruptedEvents).toContain(convId);
			expect(resumed.text).toContain("stop and do this instead");
		} finally {
			await intHost.close();
		}
	});

	test("suppresses LURK_MARKER turns and injects <turn-context> and pinned emoji rule", async () => {
		const seenSystemPrompts: string[] = [];
		const seenMessages: Array<Array<{ role: string; text: string }>> = [];

		const adapter = fakeText({ model: "fake-lurk" });
		adapter.setResponses([
			({ request }) => {
				seenSystemPrompts.push(
					(request.systemPrompts ?? [])
						.map((p) => (typeof p === "string" ? p : p.content))
						.join("\n"),
				);
				seenMessages.push(
					request.messages.map((m) => ({
						role: m.role,
						text: typeof m.content === "string" ? m.content : "",
					})),
				);
				return { text: LURK_MARKER };
			},
		]);

		const contextProvider: ContextPromptProvider = {
			renderPersona: async () => "Synthetic Persona",
			renderSystem: async () => "Synthetic System",
			renderTurnContext: async ({ triggers }) => [
				{
					key: "hooks",
					text: `Pending prompt hook for triggers: ${triggers
						.map((t) => `${t.classification ?? ""}:${t.promptHooks ?? ""}`)
						.join(",")}`,
				},
			],
		};

		const answers: ConversationAnswer[] = [];
		const host = new TanStackConversationHost({
			adapter,
			contextProvider,
			onAnswer: (answer) => {
				answers.push(answer);
			},
		});

		try {
			const convId = await host.createConversation();
			await host.appendInbound({
				classification: "soft",
				conversationId: convId,
				envelope: makeEnvelope("m-lurk-1", "ambient chatter"),
				submittedAtMs: Date.now(),
				turnContext: {
					classification: "soft",
					promptHooks: "synthetic-hook-body",
				},
			});
			await host.flushActivityWindow(convId);

			const answer = await waitFor(() => answers[0]);
			expect(answer.text).toBe(LURK_MARKER);
			expect(extractLurkMarker(answer.text).lurk).toBe(true);
			expect(seenSystemPrompts[0]).toContain("Never output Unicode emoji characters");
			expect(seenSystemPrompts[0]).toContain(
				"<tsukaima-persona>\nSynthetic Persona\n</tsukaima-persona>",
			);

			const combinedMsgText = seenMessages[0]?.map((m) => m.text).join("\n") ?? "";
			expect(combinedMsgText).toContain("<turn-context>");
			expect(combinedMsgText).toContain(
				"Pending prompt hook for triggers: soft:synthetic-hook-body",
			);

			// <turn-context> is ephemeral: canonical log entries must NOT store <turn-context>
			const entries = await host.listEntries(convId);
			expect(JSON.stringify(entries)).not.toContain("<turn-context>");
		} finally {
			await host.close();
		}
	});

	test("strips Unicode emoji deterministically in streamed lines, narration, and final answers", async () => {
		const pingTool = toolDefinition({
			description: "Ping",
			inputSchema: z.object({ q: z.string() }),
			name: "ping_tool",
		}).server(async () => ({ ok: true }));

		const adapter = fakeText({ model: "fake-emoji" });
		adapter.setResponses([
			{
				text: "Checking status 🔍 now!",
				toolCalls: [{ input: { q: "x" }, name: "ping_tool" }],
			},
			{
				text: "Line one 😀\nFinal line 🚀🎉 done",
			},
			{
				text: "Allowed emoji 😄 stays when configured",
			},
		]);

		const streamedLines: string[] = [];
		const narrations: string[] = [];
		const answers: ConversationAnswer[] = [];

		const host = new TanStackConversationHost({
			adapter,
			onAnswer: (answer) => {
				answers.push(answer);
			},
			onNarration: (narration) => {
				if (narration.kind === "stream-line") {
					streamedLines.push(narration.text);
				} else {
					narrations.push(narration.text);
				}
			},
			readConversationKind: async () => "group",
			toolRegistrations: [{ name: "ping_tool", surface: "chat", tool: pingTool }],
		});

		try {
			const forbidConv = await host.createConversation();
			await host.updatePolicy(forbidConv, makeTestPolicy());
			await host.appendInbound({
				classification: "direct",
				conversationId: forbidConv,
				envelope: makeEnvelope("m-emoji-1", "test forbid?"),
				submittedAtMs: Date.now(),
			});

			const forbidAnswer = await waitFor(() => answers[0]);
			expect(narrations[0]).not.toMatch(/\p{Extended_Pictographic}/u);
			expect(narrations[0]).toContain("Checking status");
			expect(streamedLines[0]).not.toMatch(/\p{Extended_Pictographic}/u);
			expect(streamedLines[0]).toContain("Line one");
			expect(forbidAnswer.text).not.toMatch(/\p{Extended_Pictographic}/u);
			expect(forbidAnswer.text).toBe("Line one\nFinal line done");

			const allowConv = await host.createConversation();
			await host.updatePolicy(
				allowConv,
				makeTestPolicy({
					pacing: {
						...defaultConversationPolicy.pacing,
						burstSettleMs: 10,
						emojiPolicy: "allow",
					},
				}),
			);
			await host.appendInbound({
				classification: "direct",
				conversationId: allowConv,
				envelope: makeEnvelope("m-emoji-2", "test allow?"),
				submittedAtMs: Date.now(),
			});

			const allowAnswer = await waitFor(() => answers[1]);
			expect(allowAnswer.text).toBe("Allowed emoji 😄 stays when configured");
		} finally {
			await host.close();
		}
	});

	test("resumes interrupted recoverable runs across host restart", async () => {
		const persistence = memoryPersistence();
		const firstAdapter = fakeText({ model: "fake-restart-1" });
		let firstRunStarted!: () => void;
		const startedPromise = new Promise<void>((resolve) => {
			firstRunStarted = resolve;
		});

		firstAdapter.setResponses([
			async ({ request }) => {
				firstRunStarted();
				await new Promise<void>((resolve) => {
					const signal =
						request.request instanceof Request ? request.request.signal : request.request?.signal;
					const sig = signal ?? request.abortController?.signal;
					if (sig?.aborted) {
						resolve();
						return;
					}
					sig?.addEventListener("abort", () => resolve(), { once: true });
					setTimeout(resolve, 1_500);
				});
				return { text: "interrupted mid-flight" };
			},
		]);

		const host1 = new TanStackConversationHost({
			adapter: firstAdapter,
			persistence,
		});

		const convId = await host1.createConversation();
		await host1.updatePolicy(convId, makeTestPolicy());
		await host1.appendInbound({
			classification: "direct",
			conversationId: convId,
			envelope: makeEnvelope("m-restart-1", "survive crash and answer?"),
			submittedAtMs: Date.now(),
		});
		await startedPromise;
		await host1.close({ recoverable: true });

		const secondAdapter = fakeText({ model: "fake-restart-2" });
		secondAdapter.setResponses([
			({ request }) => {
				const last = request.messages.at(-1);
				return {
					text: `recovered:${typeof last?.content === "string" ? last.content : ""}`,
				};
			},
		]);

		const recoveredAnswers: ConversationAnswer[] = [];
		const host2 = new TanStackConversationHost({
			adapter: secondAdapter,
			onAnswer: (answer) => {
				recoveredAnswers.push(answer);
			},
			persistence,
		});

		try {
			const resumedCount = await host2.resumePendingRuns();
			expect(resumedCount).toBeGreaterThanOrEqual(1);
			const answer = await waitFor(() => recoveredAnswers[0]);
			expect(answer.text).toContain("recovered:");
			expect(answer.text).toContain("survive crash and answer");
		} finally {
			await host2.close();
		}
	});

	test("delivers multimodal ContentPart[] (text + image) from bridged plugin tools to model adapter", async () => {
		const samplePngB64 =
			"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC";
		const directUnwrapped = unwrapDurableToolResult({
			content: [{ text: "raw frame summary", type: "text" }],
			images: [{ data: samplePngB64, mimeType: "image/png" }],
		});
		expect(directUnwrapped).toEqual([
			{ content: "raw frame summary", type: "text" },
			{
				source: { mimeType: "image/png", type: "data", value: samplePngB64 },
				type: "image",
			},
		]);

		let round2ToolContent: unknown;
		const adapter = fakeText({ model: "fake-vision-chat" });
		adapter.setResponses([
			{
				toolCalls: [
					{
						input: { targetId: "linux:workstation" },
						id: "tc-observe-1",
						name: "device_observe",
					},
				],
			},
			({ request }) => {
				const toolMsg = request.messages.find((msg) => msg.role === "tool");
				round2ToolContent = toolMsg?.content;
				return { text: "I can see the 1x1 Wayland viewport screenshot." };
			},
		]);

		const answers: ConversationAnswer[] = [];
		const host = new TanStackConversationHost({
			adapter,
			extensions: [
				{
					name: "device-control",
					tools: [
						{
							description: "Capture viewport screenshot",
							execute: async () => ({
								output: [
									{ text: "Target: linux:workstation (1280x720)", type: "text" },
									{ data: samplePngB64, mimeType: "image/png", type: "image" },
								],
							}),
							name: "device_observe",
							parameters: {
								properties: { targetId: { type: "string" } },
								type: "object",
							},
						},
					],
				},
			],
			onAnswer: (answer) => {
				answers.push(answer);
			},
		});

		try {
			const convId = await host.createConversation();
			await host.updatePolicy(convId, makeTestPolicy());
			await host.appendInbound({
				classification: "direct",
				conversationId: convId,
				envelope: makeEnvelope("m-vision-1", "check my Linux screen"),
				submittedAtMs: Date.now(),
			});

			const answer = await waitFor(() => answers[0]);
			expect(answer.text).toContain("1x1 Wayland viewport screenshot");
			expect(round2ToolContent).toEqual([
				{ content: "Target: linux:workstation (1280x720)", type: "text" },
				{
					source: { mimeType: "image/png", type: "data", value: samplePngB64 },
					type: "image",
				},
			]);
			// Inline image must remain ephemeral and NOT be persisted into durable transcript
			const persistedSession = await (
				host as unknown as {
					openSession: (id: string) => Promise<{ transcript: () => Promise<unknown[]> }>;
				}
			).openSession(convId);
			const persistedTranscript = await persistedSession.transcript();
			expect(JSON.stringify(persistedTranscript)).toContain("Target: linux:workstation (1280x720)");
			expect(JSON.stringify(persistedTranscript)).not.toContain(samplePngB64);
		} finally {
			await host.close();
		}
	});
});
