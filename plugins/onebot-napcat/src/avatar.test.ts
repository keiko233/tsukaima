import { describe, expect, test } from "bun:test";
import type { ChannelRequest, ConversationPolicy, MessageEnvelope } from "@tsukaima/contracts";
import {
	createPluginContext,
	type AuditEntry,
	type ChannelAdapter,
	type PluginChannelRegistry,
	type PluginConversationsApi,
	type PluginMediaApi,
	type PluginMediaRecord,
	type PluginSettingsApi,
} from "@tsukaima/sdk";
import { buildQqGroupAvatarUrl, buildQqUserAvatarUrl } from "./avatar.ts";
import {
	ONEBOT_TRANSPORT_FACTORY_BINDING,
	oneBotNapCatPlugin,
	type OneBotTransport,
	type OneBotTransportEvents,
	type OneBotTransportFactory,
} from "./index.ts";

const JPEG_BYTES = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);
const PNG_BYTES = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

class FakeTransport implements OneBotTransport {
	readonly #listeners = new Map<string, Set<(...args: unknown[]) => void>>();
	readonly sent: { action: string; params: Record<string, unknown> }[] = [];
	respondWith?: (action: string, params: Record<string, unknown>) => unknown;

	on<K extends keyof OneBotTransportEvents>(event: K, listener: OneBotTransportEvents[K]): void {
		const bucket = this.#listeners.get(event) ?? new Set();
		bucket.add(listener as (...args: unknown[]) => void);
		this.#listeners.set(event, bucket);
	}

	close(): void {
		this.#emit("close", 1000, "closed");
	}

	send(data: string): void {
		const parsed = JSON.parse(data) as {
			action: string;
			echo: string;
			params: Record<string, unknown>;
		};
		this.sent.push({ action: parsed.action, params: parsed.params });
		queueMicrotask(() => {
			try {
				const responseData = this.respondWith
					? this.respondWith(parsed.action, parsed.params)
					: { message_id: 500 };
				this.#emit(
					"message",
					JSON.stringify({ data: responseData, echo: parsed.echo, retcode: 0 }),
				);
			} catch (error) {
				this.#emit(
					"message",
					JSON.stringify({
						echo: parsed.echo,
						message: error instanceof Error ? error.message : String(error),
						retcode: 100,
						status: "failed",
					}),
				);
			}
		});
	}

	emit(name: keyof OneBotTransportEvents): void {
		this.#emit(name);
	}

	#emit(name: string, ...args: unknown[]): void {
		for (const listener of this.#listeners.get(name) ?? []) {
			listener(...args);
		}
	}
}

class Registry implements PluginChannelRegistry {
	readonly adapters = new Map<string, ChannelAdapter>();
	readonly envelopes: MessageEnvelope[] = [];
	readonly requests: ChannelRequest[] = [];

	register(adapter: ChannelAdapter): () => void {
		adapter.onEnvelope((envelope) => this.envelopes.push(envelope));
		adapter.onNotice?.((notice) => this.envelopes.push(notice as never));
		adapter.onRequest?.((request) => this.requests.push(request));
		this.adapters.set(adapter.id, adapter);
		return () => this.adapters.delete(adapter.id);
	}

	get(channelId: string): ChannelAdapter | undefined {
		return this.adapters.get(channelId);
	}

	list(): readonly ChannelAdapter[] {
		return [...this.adapters.values()];
	}
}

class InMemoryMedia implements PluginMediaApi {
	readonly records = new Map<string, { bytes: Uint8Array; record: PluginMediaRecord }>();
	readonly fetchedUrls: string[] = [];
	failUrlFetch = false;
	urlBytes: Uint8Array = JPEG_BYTES;

	async store(input: Parameters<PluginMediaApi["store"]>[0]): Promise<PluginMediaRecord> {
		const id = `media-${this.records.size + 1}`;
		const record: PluginMediaRecord = {
			createdAt: "2026-12-23T00:00:00.000Z",
			durationMs: null,
			expiresAt: null,
			height: null,
			id,
			kind: input.kind,
			metadata: input.metadata,
			mimeType: input.mimeType ?? "image/jpeg",
			sha256: `${id}-sha256`,
			sizeBytes: input.bytes.byteLength,
			source: input.source ?? "generated",
			width: null,
		};
		this.records.set(id, { bytes: input.bytes, record });
		return record;
	}

	async storeFromUrl(
		url: string,
		input: Omit<Parameters<PluginMediaApi["store"]>[0], "bytes">,
	): Promise<PluginMediaRecord> {
		this.fetchedUrls.push(url);
		if (this.failUrlFetch) throw new Error("blocked_address: fake-ip 198.18.0.10");
		return await this.store({ ...input, bytes: this.urlBytes, mimeType: "image/jpeg" });
	}

	async findById(mediaId: string): Promise<PluginMediaRecord | undefined> {
		return this.records.get(mediaId)?.record;
	}

	async findBySha(sha256: string): Promise<PluginMediaRecord | undefined> {
		for (const entry of this.records.values()) {
			if (entry.record.sha256 === sha256) return entry.record;
		}
		return undefined;
	}

	async readBytes(mediaId: string): Promise<Uint8Array> {
		const found = this.records.get(mediaId);
		if (found === undefined) throw new Error("missing blob");
		return found.bytes;
	}
}

function makePolicy(overrides?: Partial<ConversationPolicy["trigger"]>): ConversationPolicy {
	return {
		capabilities: [],
		enabled: true,
		memory: { autoExtract: true, enabled: true, scope: "user" },
		output: { allowEmoji: true, maxChars: 2000, replyMode: "normal" },
		pacing: { allowedTools: ["*"], cooldownMs: 0, maxBurst: 5 },
		personaId: null,
		sandboxWorkspaceEnabled: false,
		trigger: {
			allowlist: ["20001", "20002", "10002"],
			groupAccess: "allowlist",
			keywords: [],
			mentionOnly: true,
			privateAccess: "open",
			...overrides,
		},
		workspaceDelegationEnabled: false,
	} as unknown as ConversationPolicy;
}

async function createAvatarHarness(options?: {
	readonly conversations?: PluginConversationsApi;
	readonly media?: PluginMediaApi;
	readonly respondWith?: (action: string, params: Record<string, unknown>) => unknown;
	readonly settings?: Record<string, unknown>;
}) {
	const registry = new Registry();
	const audits: AuditEntry[] = [];
	const transports: FakeTransport[] = [];
	const transportFactory: OneBotTransportFactory = () => {
		const transport = new FakeTransport();
		if (options?.respondWith !== undefined) transport.respondWith = options.respondWith;
		transports.push(transport);
		return transport;
	};
	const settings: PluginSettingsApi = {
		get: async () => ({ wsUrl: "ws://napcat.test:3001", ...options?.settings }),
		onChange: () => () => {},
	};
	const context = createPluginContext({
		audit: { record: async (entry) => void audits.push(entry) },
		channels: registry,
		...(options?.conversations === undefined ? {} : { conversations: options.conversations }),
		...(options?.media === undefined ? {} : { media: options.media }),
		dependencies: {
			get: <T>(key: string) =>
				(key === ONEBOT_TRANSPORT_FACTORY_BINDING ? transportFactory : undefined) as T | undefined,
		},
		grantedPermissions: oneBotNapCatPlugin.manifest.permissions,
		manifest: oneBotNapCatPlugin.manifest,
		pluginId: "onebot-napcat",
		settings,
	});
	await oneBotNapCatPlugin.setup(context);
	transports[0]?.emit("open");
	return { audits, context, transports };
}

describe("onebot-napcat.viewAvatar", () => {
	test("builds validated qlogo CDN URLs and rejects non-numeric injection payloads", () => {
		expect(buildQqUserAvatarUrl("10005", 640)).toBe("https://q1.qlogo.cn/g?b=qq&nk=10005&s=640");
		expect(buildQqGroupAvatarUrl("20001", 100)).toBe("https://p.qlogo.cn/gh/20001/20001/100/");
		for (const bad of ["0", "-5", "10005&s=0", "../20001", "user@qq.com", ""]) {
			expect(() => buildQqUserAvatarUrl(bad)).toThrow("invalid-qq-user-id");
			expect(() => buildQqGroupAvatarUrl(bad)).toThrow("invalid-qq-group-id");
		}
	});

	test("is registered eager and inspects group speaker, fellow member, self, and group avatars while blocking non-members", async () => {
		const media = new InMemoryMedia();
		const harness = await createAvatarHarness({
			media,
			respondWith: (action, params) => {
				if (action === "get_group_member_info") {
					if (params.group_id === "20001" && params.user_id === "10005") {
						return {
							card: "SpeakerCard",
							group_id: 20001,
							nickname: "SpeakerNick",
							user_id: 10005,
						};
					}
					if (params.group_id === "20001" && params.user_id === "10008") {
						return { card: "", group_id: 20001, nickname: "FellowMember", user_id: 10008 };
					}
					throw new Error("member not in group");
				}
				if (action === "get_login_info") {
					return { nickname: "TsukaimaBot", user_id: 99999 };
				}
				if (action === "get_group_info" && params.group_id === "20001") {
					return { group_id: 20001, group_name: "Tsukaima Dev Group" };
				}
				return {};
			},
		});

		try {
			const tool = harness.context.tools
				.list()
				.find((entry) => entry.name === "onebot-napcat.viewAvatar");
			expect(tool?.lazy).toBe(false);

			const groupCaller = {
				channelId: "onebot",
				chatKind: "group",
				conversationId: "conv-group-1",
				platformConversationId: "20001",
				senderPlatformId: "10005",
			};

			// 1. Default: current speaker in group chat
			const speaker = await harness.context.tools.invoke(
				"onebot-napcat.viewAvatar",
				{},
				groupCaller,
			);
			expect(speaker.ok).toBe(true);
			if (!speaker.ok) throw new Error("viewAvatar failed");
			const speakerJson = JSON.parse(speaker.result.content[0]?.text ?? "{}");
			expect(speakerJson).toMatchObject({
				avatarKind: "user",
				displayName: "SpeakerCard",
				mediaId: "media-1",
				mimeType: "image/jpeg",
				size: 640,
				sizeBytes: JPEG_BYTES.byteLength,
				userId: "10005",
			});
			expect(speakerJson.data).toBeUndefined();
			expect(speaker.result.images).toEqual([
				{ data: Buffer.from(JPEG_BYTES).toString("base64"), mimeType: "image/jpeg" },
			]);
			expect(media.records.get("media-1")?.record.metadata).toMatchObject({
				avatarKind: "user",
				conversationId: "conv-group-1",
				conversationIds: ["conv-group-1"],
				userId: "10005",
			});

			// 2. Fellow group member (with @mention prefix cleaned)
			const fellow = await harness.context.tools.invoke(
				"onebot-napcat.viewAvatar",
				{ size: 100, userId: "@10008" },
				groupCaller,
			);
			expect(fellow.ok).toBe(true);
			if (!fellow.ok) throw new Error("fellow avatar failed");
			expect(JSON.parse(fellow.result.content[0]?.text ?? "{}")).toMatchObject({
				avatarKind: "user",
				displayName: "FellowMember",
				size: 100,
				userId: "10008",
			});
			expect(media.fetchedUrls.at(-1)).toBe("https://q1.qlogo.cn/g?b=qq&nk=10008&s=100");

			// 3. Non-member QQ ID in group chat is rejected without fetching qlogo
			const urlCountBefore = media.fetchedUrls.length;
			await expect(
				harness.context.tools.invoke(
					"onebot-napcat.viewAvatar",
					{ userId: "88888888" },
					groupCaller,
				),
			).rejects.toThrow("outside the current group scope");
			expect(media.fetchedUrls.length).toBe(urlCountBefore);

			// 4. Bot self avatar via get_login_info
			const selfRes = await harness.context.tools.invoke(
				"onebot-napcat.viewAvatar",
				{ userId: "self" },
				groupCaller,
			);
			expect(selfRes.ok).toBe(true);
			if (selfRes.ok) {
				expect(JSON.parse(selfRes.result.content[0]?.text ?? "{}")).toMatchObject({
					avatarKind: "user",
					displayName: "TsukaimaBot",
					isSelf: true,
					userId: "99999",
				});
			}

			// 5. Current group avatar
			const groupAvatar = await harness.context.tools.invoke(
				"onebot-napcat.viewAvatar",
				{ kind: "group" },
				groupCaller,
			);
			expect(groupAvatar.ok).toBe(true);
			if (groupAvatar.ok) {
				expect(JSON.parse(groupAvatar.result.content[0]?.text ?? "{}")).toMatchObject({
					avatarKind: "group",
					displayName: "Tsukaima Dev Group",
					groupId: "20001",
				});
			}
			expect(media.fetchedUrls.at(-1)).toBe("https://p.qlogo.cn/gh/20001/20001/640/");
		} finally {
			await oneBotNapCatPlugin.teardown?.(harness.context);
		}
	});

	test("prevents stranger UIN enumeration in private chats even under open privateAccess while allowing known friends", async () => {
		const media = new InMemoryMedia();
		const conversations = {
			get: async () => undefined,
			getPolicy: async () => makePolicy({ privateAccess: "open" }),
			list: async () => [
				{
					channelId: "onebot",
					chatObjectId: "chat-p1",
					durableConversationId: "durable-p1",
					id: "conv-private-1",
					kind: "private" as const,
					muted: false,
					platformConversationId: "10001",
					status: "active",
					title: "Peer One",
					updatedAt: "2026-12-23T00:00:00.000Z",
				},
			],
			recentMessages: async () => [],
			submitBackgroundTurn: async () => ({ accepted: false }),
		} as unknown as PluginConversationsApi;

		const harness = await createAvatarHarness({
			conversations,
			media,
			respondWith: (action, params) => {
				if (action === "get_stranger_info" && params.user_id === "10001") {
					return { nickname: "PeerOneNick", user_id: 10001 };
				}
				if (action === "get_friend_list") {
					return [{ nickname: "KnownFriend", user_id: 10002 }];
				}
				if (action === "get_group_list") {
					return [{ group_id: 20002, group_name: "Allowed Group 2" }];
				}
				return {};
			},
		});

		try {
			const privateCaller = {
				channelId: "onebot",
				chatKind: "private",
				conversationId: "conv-private-1",
				platformConversationId: "10001",
				senderPlatformId: "10001",
			};

			const peer = await harness.context.tools.invoke(
				"onebot-napcat.viewAvatar",
				{},
				privateCaller,
			);
			expect(peer.ok).toBe(true);
			if (peer.ok) {
				expect(JSON.parse(peer.result.content[0]?.text ?? "{}")).toMatchObject({
					displayName: "PeerOneNick",
					userId: "10001",
				});
			}

			// Arbitrary unknown stranger UIN is rejected even though privateAccess === "open"
			await expect(
				harness.context.tools.invoke(
					"onebot-napcat.viewAvatar",
					{ userId: "77777777" },
					privateCaller,
				),
			).rejects.toThrow("cross-chat-target-unknown");

			// Known friend on bot friend list succeeds
			const friend = await harness.context.tools.invoke(
				"onebot-napcat.viewAvatar",
				{ userId: "10002" },
				privateCaller,
			);
			expect(friend.ok).toBe(true);

			// Disallowed cross-chat group (not in allowlist) is denied
			await expect(
				harness.context.tools.invoke(
					"onebot-napcat.viewAvatar",
					{ groupId: "30009", kind: "group" },
					privateCaller,
				),
			).rejects.toThrow("cross-chat-target-not-allowed");
		} finally {
			await oneBotNapCatPlugin.teardown?.(harness.context);
		}
	});

	test("falls back to NapCat get_image and mints a MediaService record when host URL fetch fails", async () => {
		const media = new InMemoryMedia();
		media.failUrlFetch = true;
		const harness = await createAvatarHarness({
			media,
			respondWith: (action) => {
				if (action === "get_image") {
					return { base64: Buffer.from(PNG_BYTES).toString("base64") };
				}
				return {};
			},
		});

		try {
			const res = await harness.context.tools.invoke(
				"onebot-napcat.viewAvatar",
				{},
				{
					channelId: "onebot",
					chatKind: "private",
					conversationId: "conv-fallback",
					platformConversationId: "10001",
					senderPlatformId: "10001",
				},
			);
			expect(res.ok).toBe(true);
			if (!res.ok) throw new Error("fallback failed");
			const summary = JSON.parse(res.result.content[0]?.text ?? "{}");
			expect(summary).toMatchObject({
				avatarKind: "user",
				mediaId: "media-1",
				mimeType: "image/png",
				sizeBytes: PNG_BYTES.byteLength,
				userId: "10001",
			});
			expect(res.result.images?.[0]?.mimeType).toBe("image/png");
		} finally {
			await oneBotNapCatPlugin.teardown?.(harness.context);
		}
	});
});
