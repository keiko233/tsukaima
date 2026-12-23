import { afterEach, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { MessageEnvelope } from "@tsukaima/contracts";
import { createAdapterBackedModelPort, createOpenAICompatibleAdapter } from "@tsukaima/core";
import { chatObjects, conversations } from "@tsukaima/db";
import {
	MODEL_CAPABILITIES,
	type PluginImageGenerateRequest,
	type PluginModelCompleteRequest,
	type PluginModelProvider,
} from "@tsukaima/sdk";
import {
	ONEBOT_TRANSPORT_FACTORY_BINDING,
	type OneBotTransport,
	type OneBotTransportFactory,
} from "@tsukaima-plugin/onebot-napcat";
import { createApp } from "../src/app.ts";
import type { TsukaimaLifecycle } from "../src/lifecycle.ts";

const SAMPLE_PNG = new Uint8Array([
	0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
	0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01, 0x08, 0x02, 0x00, 0x00, 0x00, 0x90, 0x77, 0x53,
	0xde, 0x00, 0x00, 0x00, 0x0c, 0x49, 0x44, 0x41, 0x54, 0x78, 0x9c, 0x63, 0xf8, 0xcf, 0xc0, 0x00,
	0x00, 0x03, 0x01, 0x01, 0x00, 0xc9, 0xfe, 0x92, 0xef, 0x00, 0x00, 0x00, 0x00, 0x49, 0x45, 0x4e,
	0x44, 0xae, 0x42, 0x60, 0x82,
]);
const SAMPLE_PNG_B64 = Buffer.from(SAMPLE_PNG).toString("base64");

const directories: string[] = [];
const lifecycles: TsukaimaLifecycle[] = [];

afterEach(async () => {
	await Promise.all(
		lifecycles.splice(0).map((lifecycle) => lifecycle.stop().catch(() => undefined)),
	);
	await Promise.all(
		directories.splice(0).map((directory) => fs.rm(directory, { force: true, recursive: true })),
	);
});

type RecordedAction = { readonly action: string; readonly params: Record<string, unknown> };
type CapturedChatRequest = {
	readonly messages?: readonly Record<string, unknown>[];
	readonly tools?: readonly {
		readonly function?: { readonly name?: string };
		readonly name?: string;
	}[];
};

function createOneBotTransportSpy() {
	const actions: RecordedAction[] = [];
	const connections: Array<{ emitOpen: () => void }> = [];
	let nextMessageId = 9_500;
	let respond: ((action: string, params: Record<string, unknown>) => unknown) | undefined;
	const createTransport: OneBotTransportFactory = (): OneBotTransport => {
		const listeners = new Map<string, (value?: unknown) => void>();
		connections.push({ emitOpen: () => listeners.get("open")?.() });
		return {
			close: () => listeners.get("close")?.(),
			on: (name, listener) => {
				listeners.set(name, listener as (value?: unknown) => void);
			},
			send: (data) => {
				const parsed = JSON.parse(data) as {
					action: string;
					echo: string;
					params: Record<string, unknown>;
				};
				actions.push({ action: parsed.action, params: parsed.params });
				const custom = respond?.(parsed.action, parsed.params);
				if (custom instanceof Error) {
					queueMicrotask(() => {
						listeners.get("message")?.(
							JSON.stringify({
								data: null,
								echo: parsed.echo,
								message: custom.message,
								retcode: 100,
								status: "failed",
							}),
						);
					});
					return;
				}
				const responseData =
					custom ??
					(parsed.action === "get_group_list" || parsed.action === "get_friend_list"
						? []
						: parsed.action === "get_group_msg_history" ||
							  parsed.action === "get_friend_msg_history"
							? { messages: [] }
							: { message_id: nextMessageId++ });
				queueMicrotask(() => {
					listeners.get("message")?.(
						JSON.stringify({ data: responseData, echo: parsed.echo, retcode: 0 }),
					);
				});
			},
		};
	};
	return {
		actions,
		connections,
		createTransport,
		setRespond: (handler: typeof respond) => {
			respond = handler;
		},
	};
}

async function createAvatarHarness(options?: {
	readonly scriptedChatResponses?: readonly ((
		request: CapturedChatRequest,
		index: number,
	) => Record<string, unknown>)[];
}) {
	const directory = await fs.mkdtemp(join(tmpdir(), "tsukaima-avatar-e2e-"));
	directories.push(directory);
	const onebot = createOneBotTransportSpy();
	const capturedChat: CapturedChatRequest[] = [];
	const visionRequests: PluginModelCompleteRequest[] = [];
	const imageEditRequests: PluginImageGenerateRequest[] = [];

	const model = createAdapterBackedModelPort({
		adapterPort: {
			resolveAdapter: async (input) => ({
				adapter: createOpenAICompatibleAdapter(input.modelId, {
					apiKey: "test-key",
					baseURL: "http://capture.invalid/v1",
					fetch: (async (_input, init) => {
						const request = JSON.parse(String(init?.body ?? "{}")) as CapturedChatRequest;
						const turnIndex = capturedChat.length;
						capturedChat.push(request);
						const responder = options?.scriptedChatResponses?.[turnIndex];
						const choiceMessage = responder?.(request, turnIndex) ?? { content: "ok" };
						const finishReason = Array.isArray(choiceMessage.tool_calls) ? "tool_calls" : "stop";
						return Response.json({
							choices: [{ finish_reason: finishReason, message: choiceMessage }],
							id: `resp-${turnIndex}`,
							model: "capture-vision-model",
							usage: { completion_tokens: 1, prompt_tokens: 1, total_tokens: 2 },
						});
					}) as typeof fetch,
				}),
				modelId: input.modelId,
				providerId: input.providerId,
				supportsReasoning: false,
			}),
		},
		api: "openai-compatible",
		baseUrl: "http://capture.invalid/v1",
		models: [
			{
				capabilities: ["basic-chat", "tool-use", MODEL_CAPABILITIES.imageInput],
				id: "capture-vision-model",
				input: ["text", "image"],
			},
		],
		providerId: "openai-compatible",
	});

	const { lifecycle } = createApp(
		{
			TSUKAIMA_DATA_DIR: directory,
			TSUKAIMA_ONEBOT_WS_URL: "ws://napcat.test:3001",
			TSUKAIMA_PORT: "7420",
			TSUKAIMA_WEB_ORIGIN: "http://127.0.0.1:7421",
		},
		{
			model,
			pluginBindings: new Map([[ONEBOT_TRANSPORT_FACTORY_BINDING, onebot.createTransport]]),
		},
	);
	await lifecycle.start();
	lifecycles.push(lifecycle);
	onebot.connections[0]?.emitOpen();

	const multimodalProvider: PluginModelProvider = {
		complete: async (request) => {
			visionRequests.push(request);
			return {
				modelId: "vision-inspector",
				providerId: "test-multimodal",
				text: "Avatar shows a minimalist pixel cat profile icon.",
			};
		},
		createPort: () => {
			throw new Error("chat port unused");
		},
		generateImage: async (request) => {
			imageEditRequests.push(request);
			return {
				images: [{ bytes: SAMPLE_PNG, height: 64, mimeType: "image/png", width: 64 }],
				modelId: "avatar-stylizer",
				providerId: "test-multimodal",
			};
		},
		id: "test-multimodal",
		isConfigured: () => true,
		listModels: () => [
			{
				capabilities: [
					MODEL_CAPABILITIES.imageInput,
					MODEL_CAPABILITIES.imageGenerate,
					MODEL_CAPABILITIES.imageEdit,
				],
				id: "vision-inspector",
				input: ["text", "image"],
				output: ["text", "image"],
			},
		],
	};
	lifecycle.pluginHost.registerModelProvider("test-multimodal", multimodalProvider);

	return { capturedChat, imageEditRequests, lifecycle, onebot, visionRequests };
}

async function createExternalSession(
	lifecycle: TsukaimaLifecycle,
	input: {
		readonly kind: "group" | "private";
		readonly platformConversationId: string;
		readonly title: string;
	},
) {
	const host = lifecycle.conversationHost;
	const database = lifecycle.domainDatabase;
	if (host === undefined || database === undefined) throw new Error("lifecycle not ready");
	const durableConversationId = await host.createConversation();
	const chatId = randomUUID();
	const sessionId = randomUUID();
	const now = new Date().toISOString();
	await database.insert(chatObjects).values({
		channelId: "onebot",
		createdAt: now,
		id: chatId,
		kind: input.kind,
		platformConversationId: input.platformConversationId,
		title: input.title,
		updatedAt: now,
	});
	await database.insert(conversations).values({
		channelId: "onebot",
		chatObjectId: chatId,
		createdAt: now,
		durableConversationId,
		id: sessionId,
		isReceiving: 1,
		kind: input.kind,
		platformConversationId: input.platformConversationId,
		title: input.title,
		updatedAt: now,
	});
	const policy = await lifecycle.conversationPolicy.effectivePolicy(sessionId);
	const apply = (
		lifecycle as unknown as {
			applySessionToolPolicy(
				id: string,
				policy: { readonly capabilities: readonly string[] },
			): Promise<void>;
		}
	).applySessionToolPolicy.bind(lifecycle);
	await apply(durableConversationId, { capabilities: policy.capabilities });
	return { chatId, durableConversationId, sessionId };
}

const groupEnvelope = (
	id: string,
	text: string,
	platformConversationId: string,
): MessageEnvelope => ({
	channelId: "onebot",
	channelKind: "onebot-v11",
	conversationKey: { groupId: platformConversationId, kind: "group", peerId: "10005" },
	id,
	mentions: [],
	parts: [{ text, type: "text" }],
	sender: { displayName: "Tester", id: "10005", platformId: "10005" },
	source: { messageId: id, receivedAtMs: Date.now(), timestampMs: Date.now() },
});

async function waitFor<T>(read: () => T | undefined, timeoutMs = 10_000): Promise<T> {
	const startedAt = Date.now();
	while (Date.now() - startedAt < timeoutMs) {
		const value = read();
		if (value !== undefined) return value;
		await Bun.sleep(20);
	}
	throw new Error("Timed out waiting for condition");
}

async function invokeOk(
	lifecycle: TsukaimaLifecycle,
	name: string,
	input: Record<string, unknown>,
	conversationId: string,
) {
	const outcome = await lifecycle.pluginHost.invokeTool(name, input, { conversationId });
	if (!outcome.ok) throw new Error(`tool denied: ${outcome.reason}`);
	return outcome.result;
}

describe("OneBot viewAvatar multimodal pipeline", () => {
	test("injects ephemeralToolImages on vision chat turns while keeping durable tool output compact", async () => {
		const harness = await createAvatarHarness({
			scriptedChatResponses: [
				() => ({
					content: null,
					tool_calls: [
						{
							function: {
								arguments: JSON.stringify({ size: 640, userId: "10005" }),
								name: "onebot-napcat_viewAvatar",
							},
							id: "call_avatar_1",
							type: "function",
						},
					],
				}),
				() => ({ content: "Nice pixel cat avatar!" }),
			],
		});
		harness.onebot.setRespond((action, params) => {
			if (action === "get_group_member_info") {
				return { card: "MajoKeiko", nickname: "Keiko", user_id: Number(params.user_id) };
			}
			if (action === "get_image") {
				return { base64: SAMPLE_PNG_B64, file: String(params.file ?? "") };
			}
			return undefined;
		});
		// Force deterministic offline fallback to NapCat get_image without external DNS/HTTP.
		harness.lifecycle.media.storeFromUrl = async () => {
			throw new Error("simulated Fake-IP DNS block on qlogo.cn");
		};

		const session = await createExternalSession(harness.lifecycle, {
			kind: "group",
			platformConversationId: "20001",
			title: "Avatar test group",
		});
		const host = harness.lifecycle.conversationHost;
		if (host === undefined) throw new Error("host missing");

		await host.append({
			conversationId: session.durableConversationId,
			envelope: groupEnvelope("msg-avatar-1", "看看我的头像", "20001"),
			forceSubmit: true,
			submittedAtMs: Date.now(),
		});

		const secondTurnRequest = await waitFor(() => harness.capturedChat[1]);
		const serializedMessages = JSON.stringify(secondTurnRequest.messages ?? []);
		expect(serializedMessages).toContain(`data:image/png;base64,${SAMPLE_PNG_B64}`);
		const toolMessage = (secondTurnRequest.messages ?? []).find((msg) => msg.role === "tool");
		const toolPayload = JSON.parse(String(toolMessage?.content ?? "{}")) as Record<string, unknown>;
		expect(toolPayload).toMatchObject({
			avatarKind: "user",
			displayName: "MajoKeiko",
			mimeType: "image/png",
			size: 640,
			userId: "10005",
		});
		expect(typeof toolPayload.mediaId).toBe("string");
		expect(toolPayload.data).toBeUndefined();
	});

	test("bridges deduplicated channel mediaIds into media-understanding and image-generation while enforcing scope", async () => {
		const harness = await createAvatarHarness();
		const current = await createExternalSession(harness.lifecycle, {
			kind: "group",
			platformConversationId: "20001",
			title: "Current group",
		});
		const priorChat = await createExternalSession(harness.lifecycle, {
			kind: "group",
			platformConversationId: "20002",
			title: "Prior group where same bytes appeared as channel image",
		});
		const unrelated = await createExternalSession(harness.lifecycle, {
			kind: "group",
			platformConversationId: "20003",
			title: "Unrelated group",
		});

		// Pre-seed identical bytes as an inbound channel image in priorChat so SHA-256 deduplicates!
		const preExisting = await harness.lifecycle.media.store({
			bytes: SAMPLE_PNG,
			kind: "image",
			mimeType: "image/png",
			source: "channel",
		});
		expect(preExisting.source).toBe("channel");

		harness.onebot.setRespond((action, params) => {
			if (action === "get_group_member_info") {
				if (String(params.group_id) === "20001" && String(params.user_id) === "10088") {
					return { card: "GroupMate", nickname: "Mate", user_id: 10088 };
				}
				return new Error("member not found");
			}
			if (action === "get_login_info") {
				return { nickname: "TsukaimaBot", user_id: 999001 };
			}
			return undefined;
		});

		// Stub storeFromUrl to simulate direct qlogo CDN ingestion into MediaService.store.
		harness.lifecycle.media.storeFromUrl = async (url, options) =>
			await harness.lifecycle.media.store({
				bytes: SAMPLE_PNG,
				kind: options.kind,
				metadata: options.metadata,
				mimeType: "image/png",
				source: options.source,
				sourceUrl: url,
			});

		// 1. Non-member stranger UIN in group chat fails closed (anti-enumeration).
		await expect(
			harness.lifecycle.pluginHost.invokeTool(
				"onebot-napcat.viewAvatar",
				{ userId: "777888999" },
				{ conversationId: current.durableConversationId },
			),
		).rejects.toThrow("outside the current group scope");

		// 2. Group member avatar succeeds and merges current.durableConversationId onto deduplicated row.
		const viewed = await invokeOk(
			harness.lifecycle,
			"onebot-napcat.viewAvatar",
			{ size: 640, userId: "10088" },
			current.durableConversationId,
		);
		const summary = JSON.parse(viewed.content[0]?.text ?? "{}") as {
			avatarKind: string;
			displayName?: string;
			mediaId?: string;
			sha256?: string;
		};
		expect(summary.avatarKind).toBe("user");
		expect(summary.displayName).toBe("GroupMate");
		expect(summary.mediaId).toBe(preExisting.id);
		expect(viewed.images?.[0]).toEqual({ data: SAMPLE_PNG_B64, mimeType: "image/png" });

		// 3. Text-only primary models can delegate inspection to media-understanding in current chat,
		//    even though the deduplicated row kept source="channel" from priorChat!
		const understood = await invokeOk(
			harness.lifecycle,
			"media-understanding.inspect",
			{ mediaId: preExisting.id, modality: "image", question: "Describe this avatar" },
			current.durableConversationId,
		);
		expect(understood.content[0]?.text).toContain("minimalist pixel cat");
		expect(harness.visionRequests).toHaveLength(1);

		// 4. Unrelated third conversation is still strictly denied by media-understanding!
		const denied = await invokeOk(
			harness.lifecycle,
			"media-understanding.inspect",
			{ mediaId: preExisting.id, modality: "image" },
			unrelated.durableConversationId,
		);
		expect(denied.content[0]?.text).toContain("media_not_in_conversation");
		expect(priorChat.durableConversationId).not.toBe(unrelated.durableConversationId);

		// 5. image-generation can stylize/edit the avatar via referenceMediaIds and stamp conversationId.
		const edited = await invokeOk(
			harness.lifecycle,
			"image-generation.generate_image",
			{
				prompt: "Add a festive winter scarf to this avatar",
				referenceMediaIds: [preExisting.id],
				sendToChat: false,
			},
			current.durableConversationId,
		);
		expect(harness.imageEditRequests).toHaveLength(1);
		expect(harness.imageEditRequests[0]?.referenceImages?.[0]?.mimeType).toBe("image/png");
		expect(Buffer.from(harness.imageEditRequests[0]?.referenceImages?.[0]?.bytes ?? [])).toEqual(
			Buffer.from(SAMPLE_PNG),
		);
		const editedPayload = JSON.parse(edited.content[0]?.text ?? "{}") as {
			mediaIds?: readonly string[];
		};
		const generatedMediaId = editedPayload.mediaIds?.[0];
		expect(typeof generatedMediaId).toBe("string");

		// 6. Bot "self" avatar and current group avatar both resolve cleanly.
		const selfAvatar = await invokeOk(
			harness.lifecycle,
			"onebot-napcat.viewAvatar",
			{ userId: "self" },
			current.durableConversationId,
		);
		expect(JSON.parse(selfAvatar.content[0]?.text ?? "{}")).toMatchObject({
			avatarKind: "user",
			displayName: "TsukaimaBot",
			isSelf: true,
			userId: "999001",
		});

		const groupAvatar = await invokeOk(
			harness.lifecycle,
			"onebot-napcat.viewAvatar",
			{ targetKind: "group" },
			current.durableConversationId,
		);
		expect(JSON.parse(groupAvatar.content[0]?.text ?? "{}")).toMatchObject({
			avatarKind: "group",
			groupId: "20001",
		});
	});
});
