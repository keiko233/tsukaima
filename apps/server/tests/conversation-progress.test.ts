import { describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { MessageEnvelope } from "@tsukaima/contracts";
import {
	createAdapterBackedModelPort,
	createFakeModel,
	createOpenAICompatibleAdapter,
	createSlowStreamingModel,
	type ModelPort,
} from "@tsukaima/core";
import { chatObjects, conversations } from "@tsukaima/db";
import {
	ONEBOT_TRANSPORT_FACTORY_BINDING,
	type OneBotTransport,
	type OneBotTransportFactory,
} from "@tsukaima-plugin/onebot-napcat";
import { createApp } from "../src/app.ts";
import {
	createConversationProgressState,
	deliverConversationProgress,
} from "../src/lifecycle/conversation-progress.ts";
import { TsukaimaLifecycle } from "../src/lifecycle.ts";

const directories: string[] = [];
const lifecycles: TsukaimaLifecycle[] = [];

async function dispose() {
	await Promise.all(lifecycles.splice(0).map((lifecycle) => lifecycle.stop()));
	await Promise.all(
		directories.splice(0).map((directory) => rm(directory, { force: true, recursive: true })),
	);
}

function createTransportSpy() {
	const actions: Array<{ action: string; params: Record<string, unknown> }> = [];
	let messageId = 7_000;
	const factory: OneBotTransportFactory = () => {
		const listeners = new Map<string, (value?: unknown) => void>();
		queueMicrotask(() => listeners.get("open")?.());
		return {
			close: () => listeners.get("close")?.(),
			on: (name, listener) => listeners.set(name, listener as (value?: unknown) => void),
			send: (data) => {
				const parsed = JSON.parse(data) as {
					action: string;
					echo: string;
					params: Record<string, unknown>;
				};
				actions.push({ action: parsed.action, params: parsed.params });
				messageId += 1;
				queueMicrotask(() =>
					listeners.get("message")?.(
						JSON.stringify({ data: { message_id: messageId }, echo: parsed.echo, retcode: 0 }),
					),
				);
			},
		} satisfies OneBotTransport;
	};
	return { actions, factory };
}

async function startHarness(model: ModelPort): Promise<{
	lifecycle: TsukaimaLifecycle;
	sends: ReturnType<typeof createTransportSpy>["actions"];
}> {
	const directory = await mkdtemp(join(tmpdir(), "tsukaima-conversation-progress-"));
	directories.push(directory);
	const transport = createTransportSpy();
	const { lifecycle } = createApp(
		{
			TSUKAIMA_DATA_DIR: directory,
			TSUKAIMA_ONEBOT_WS_URL: "ws://synthetic-transport.invalid",
			TSUKAIMA_PORT: "7420",
		},
		{
			model,
			pluginBindings: new Map([[ONEBOT_TRANSPORT_FACTORY_BINDING, transport.factory]]),
			reply: { progressNoticeMs: 15, reconcileIntervalMs: 30_000 },
		},
	);
	await lifecycle.start();
	lifecycles.push(lifecycle);
	return { lifecycle, sends: transport.actions };
}

async function seedPrivateChat(lifecycle: TsukaimaLifecycle) {
	const host = lifecycle.conversationHost;
	const database = lifecycle.domainDatabase;
	if (host === undefined || database === undefined) throw new Error("Lifecycle not ready");
	const durableConversationId = await host.createConversation();
	const chatId = randomUUID();
	const sessionId = randomUUID();
	const now = new Date().toISOString();
	await database.insert(chatObjects).values({
		channelId: "onebot",
		createdAt: now,
		id: chatId,
		kind: "private",
		platformConversationId: "synthetic-user",
		title: "Synthetic progress chat",
		updatedAt: now,
	});
	await database.insert(conversations).values({
		channelId: "onebot",
		chatObjectId: chatId,
		createdAt: now,
		durableConversationId,
		id: sessionId,
		isReceiving: 1,
		kind: "private",
		platformConversationId: "synthetic-user",
		title: "Synthetic progress chat",
		updatedAt: now,
	});
	await lifecycle.updatePluginConfig("onebot-napcat", { adminUsers: ["synthetic-user"] });
	await lifecycle.conversationPolicy.update({
		conversationId: sessionId,
		policy: {
			pacing: { narrationMinIntervalMs: 0, replyDelayEnabled: false, sendIntervalMs: 0 },
			workspaceDelegationEnabled: true,
		},
		scope: "conversation",
	});
	return { durableConversationId, sessionId };
}

function envelope(id: string): MessageEnvelope {
	return {
		channelId: "onebot",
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

async function waitFor<T>(read: () => T | undefined, timeoutMs = 8_000): Promise<T> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		const value = read();
		if (value !== undefined) return value;
		await Bun.sleep(15);
	}
	throw new Error("Timed out waiting for condition");
}

function sentText(actions: ReturnType<typeof createTransportSpy>["actions"]): string[] {
	return actions
		.filter((action) => action.action === "send_private_msg")
		.map((action) => JSON.stringify(action.params));
}

describe("chat progress and terminal feedback", () => {
	test("sends progress before a slow model's final answer", async () => {
		const { lifecycle, sends } = await startHarness(
			createSlowStreamingModel(["synthetic finished answer"], { delayMs: 100 }),
		);
		try {
			const session = await seedPrivateChat(lifecycle);
			await lifecycle.conversationHost!.append({
				conversationId: session.durableConversationId,
				envelope: envelope("slow-model"),
				forceSubmit: true,
				submittedAtMs: Date.now(),
			});
			await waitFor(() => sentText(sends)[1]);
			expect(sends.some((action) => action.action === "set_input_status")).toBe(true);
			expect(sentText(sends)[0]).not.toContain("我还在处理，有结果就告诉你。");
			expect(sentText(sends)[1]).toContain("synthetic finished answer");
		} finally {
			await dispose();
		}
	}, 15_000);

	test("delivers a retryable failure for empty chat output but keeps background silence", async () => {
		const { lifecycle, sends } = await startHarness(createFakeModel({ responses: ["", ""] }));
		try {
			const session = await seedPrivateChat(lifecycle);
			await lifecycle.conversationHost!.append({
				conversationId: session.durableConversationId,
				envelope: envelope("empty-model"),
				forceSubmit: true,
				submittedAtMs: Date.now(),
			});
			await waitFor(() => sentText(sends)[0]);
			expect(sentText(sends)[0]).toContain("这次处理没有正常完成，你可以让我再试一次。");
			const background = await lifecycle.conversationHost!.runBackgroundTurn({
				conversationId: session.durableConversationId,
				kind: "proactive",
				prompt: "synthetic silent background turn",
			});
			expect(background.text).toBe("");
			await Bun.sleep(50);
			expect(sentText(sends)).toHaveLength(1);
		} finally {
			await dispose();
		}
	}, 15_000);

	test("acknowledges a successful workspace result and ends without polling", async () => {
		const parentCalls: string[] = [];
		let workspaceRequests = 0;
		let releaseWorkspace!: () => void;
		const workspaceGate = new Promise<void>((resolve) => (releaseWorkspace = resolve));
		const fetch = async (_input: string | URL | Request, init?: RequestInit) => {
			const request = JSON.parse(String(init?.body ?? "{}")) as {
				messages?: readonly { content?: unknown; role: string }[];
			};
			const last = request.messages?.at(-1);
			const text = typeof last?.content === "string" ? last.content : "";
			if (last?.role === "tool") {
				parentCalls.push("tool-result");
				return Response.json({
					choices: [{ finish_reason: "stop", message: { content: "" } }],
					id: "parent-finished",
					model: "capture-model",
					usage: { completion_tokens: 1, prompt_tokens: 1, total_tokens: 2 },
				});
			}
			if (text.includes("[Workspace subagent finished]")) {
				return Response.json({
					choices: [{ finish_reason: "stop", message: { content: "synthetic result reported" } }],
					id: "workspace-reported",
					model: "capture-model",
					usage: { completion_tokens: 1, prompt_tokens: 1, total_tokens: 2 },
				});
			}
			if (text.includes("synthetic delegated goal")) {
				workspaceRequests += 1;
				await workspaceGate;
				return Response.json({
					choices: [{ finish_reason: "stop", message: { content: "synthetic workspace result" } }],
					id: "workspace-finished",
					model: "capture-model",
					usage: { completion_tokens: 1, prompt_tokens: 1, total_tokens: 2 },
				});
			}
			parentCalls.push("workspace_spawn");
			return Response.json({
				choices: [
					{
						finish_reason: "tool_calls",
						message: {
							content: null,
							tool_calls: [
								{
									function: {
										arguments: '{"goal":"synthetic delegated goal"}',
										name: "workspace_spawn",
									},
									id: "spawn-parent-workspace",
									type: "function",
								},
							],
						},
					},
				],
				id: "spawn-parent-workspace",
				model: "capture-model",
				usage: { completion_tokens: 1, prompt_tokens: 1, total_tokens: 2 },
			});
		};
		const model = createAdapterBackedModelPort({
			adapterPort: {
				resolveAdapter: async (input) => ({
					adapter: createOpenAICompatibleAdapter(input.modelId, {
						apiKey: "synthetic-api-key",
						baseURL: "http://capture.invalid/v1",
						fetch: fetch as typeof globalThis.fetch,
					}),
					modelId: input.modelId,
					providerId: input.providerId,
					supportsReasoning: false,
				}),
			},
			api: "openai-compatible",
			baseUrl: "http://capture.invalid/v1",
			models: [{ capabilities: ["basic-chat", "tool-use"], id: "capture-model" }],
			providerId: "openai-compatible",
		});
		const { lifecycle, sends } = await startHarness(model);
		try {
			const session = await seedPrivateChat(lifecycle);
			await lifecycle.conversationHost!.append({
				conversationId: session.durableConversationId,
				envelope: envelope("delegated-model"),
				forceSubmit: true,
				submittedAtMs: Date.now(),
			});
			await waitFor(() => sentText(sends)[0]);
			expect(sentText(sends)[0]).not.toContain("已经交给独立工作区处理了");
			releaseWorkspace();
			await waitFor(() => (workspaceRequests === 1 ? true : undefined));
			expect(parentCalls).toEqual(["workspace_spawn", "tool-result"]);
			expect(sentText(sends).join("\n")).not.toContain("这次处理没有正常完成");
		} finally {
			await dispose();
		}
	}, 15_000);

	test("delivers at most one working notice per turn even across repeated triggers", async () => {
		const { lifecycle, sends } = await startHarness(createFakeModel({ responses: ["ok"] }));
		try {
			const session = await seedPrivateChat(lifecycle);
			lifecycle.replyDispatcher.beginTurn(session.durableConversationId);
			const first = await deliverConversationProgress({
				conversationId: session.durableConversationId,
				policy: lifecycle.conversationPolicy,
				progress: { hasNonSilentTool: false, kind: "working", milestone: "idle:1" },
				readConversationKind: () => Promise.resolve("private"),
				replyDispatcher: lifecycle.replyDispatcher,
				runtimeLog: lifecycle.logger,
				submissionRequestId: "req-1",
				toolNames: [],
			});
			const secondSameReq = await deliverConversationProgress({
				conversationId: session.durableConversationId,
				policy: lifecycle.conversationPolicy,
				progress: { hasNonSilentTool: false, kind: "working", milestone: "idle:2" },
				readConversationKind: () => Promise.resolve("private"),
				replyDispatcher: lifecycle.replyDispatcher,
				runtimeLog: lifecycle.logger,
				submissionRequestId: "req-1",
				toolNames: [],
			});
			const secondJoinedReq = await deliverConversationProgress({
				conversationId: session.durableConversationId,
				policy: lifecycle.conversationPolicy,
				progress: { hasNonSilentTool: false, kind: "working", milestone: "idle:3" },
				readConversationKind: () => Promise.resolve("private"),
				replyDispatcher: lifecycle.replyDispatcher,
				runtimeLog: lifecycle.logger,
				submissionRequestId: "req-2",
				toolNames: [],
			});
			expect(first).toBe(true);
			expect(secondSameReq).toBe(false);
			expect(secondJoinedReq).toBe(false);
			expect(sentText(sends)).toHaveLength(1);
			expect(sentText(sends)[0]).not.toContain("我还在处理，有结果就告诉你。");
		} finally {
			await dispose();
		}
	}, 15_000);

	test("uses persona composer, enforces cross-turn cooldown with typing fallback, and guards group pure thinking", async () => {
		const { lifecycle, sends } = await startHarness(createFakeModel({ responses: ["ok"] }));
		try {
			const session = await seedPrivateChat(lifecycle);
			const state = createConversationProgressState();
			let nowMs = 1_000_000;

			// Group chat pure thinking (no non-silent tool) stays silent.
			lifecycle.replyDispatcher.beginTurn(session.durableConversationId);
			const groupThinking = await deliverConversationProgress({
				conversationId: session.durableConversationId,
				now: () => nowMs,
				policy: lifecycle.conversationPolicy,
				progress: { hasNonSilentTool: false, kind: "working", milestone: "idle:group" },
				readConversationKind: () => Promise.resolve("group"),
				replyDispatcher: lifecycle.replyDispatcher,
				runtimeLog: lifecycle.logger,
				state,
				submissionRequestId: "req-group-1",
				toolNames: [],
			});
			expect(groupThinking).toBe(false);
			expect(sentText(sends)).toHaveLength(0);

			// Turn 1 in private chat uses persona-composed text.
			lifecycle.replyDispatcher.beginTurn(session.durableConversationId);
			const turn1 = await deliverConversationProgress({
				composeText: async () => "鱼鱼还在帮你翻呢，等下哦",
				conversationId: session.durableConversationId,
				now: () => nowMs,
				policy: lifecycle.conversationPolicy,
				progress: { hasNonSilentTool: true, kind: "working", milestone: "idle:t1" },
				readConversationKind: () => Promise.resolve("private"),
				replyDispatcher: lifecycle.replyDispatcher,
				runtimeLog: lifecycle.logger,
				state,
				submissionRequestId: "req-turn-1",
				toolNames: ["web_search"],
				workingCooldownMs: 600_000,
			});
			expect(turn1).toBe(true);
			expect(sentText(sends)).toHaveLength(1);
			expect(sentText(sends)[0]).toContain("鱼鱼还在帮你翻呢，等下哦");

			// Turn 2 one minute later is within cross-turn cooldown: no chat bubble, only typing pulse.
			nowMs += 60_000;
			lifecycle.replyDispatcher.beginTurn(session.durableConversationId);
			const typingCountBefore = sends.filter((a) => a.action === "set_input_status").length;
			const turn2 = await deliverConversationProgress({
				composeText: async () => "不应发出的第二条",
				conversationId: session.durableConversationId,
				now: () => nowMs,
				policy: lifecycle.conversationPolicy,
				progress: { hasNonSilentTool: true, kind: "working", milestone: "idle:t2" },
				readConversationKind: () => Promise.resolve("private"),
				replyDispatcher: lifecycle.replyDispatcher,
				runtimeLog: lifecycle.logger,
				state,
				submissionRequestId: "req-turn-2",
				toolNames: ["web_search"],
				workingCooldownMs: 600_000,
			});
			expect(turn2).toBe(false);
			expect(sentText(sends)).toHaveLength(1);
			expect(sends.filter((a) => a.action === "set_input_status").length).toBeGreaterThan(
				typingCountBefore,
			);

			// Turn 3 after cooldown expires: drops progress if real output arrives during composition.
			nowMs += 600_000;
			lifecycle.replyDispatcher.beginTurn(session.durableConversationId);
			let pending = true;
			const turn3 = await deliverConversationProgress({
				composeText: async () => {
					pending = false;
					return "迟到的进度提示";
				},
				conversationId: session.durableConversationId,
				isStillPending: () => pending,
				now: () => nowMs,
				policy: lifecycle.conversationPolicy,
				progress: { hasNonSilentTool: true, kind: "working", milestone: "idle:t3" },
				readConversationKind: () => Promise.resolve("private"),
				replyDispatcher: lifecycle.replyDispatcher,
				runtimeLog: lifecycle.logger,
				state,
				submissionRequestId: "req-turn-3",
				toolNames: ["web_search"],
				workingCooldownMs: 600_000,
			});
			expect(turn3).toBe(false);
			expect(sentText(sends)).toHaveLength(1);
		} finally {
			await dispose();
		}
	}, 15_000);
});
