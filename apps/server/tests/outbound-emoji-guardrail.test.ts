import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { and, eq } from "drizzle-orm";
import { chatObjects, conversations, messages } from "@tsukaima/db";
import {
	ONEBOT_TRANSPORT_FACTORY_BINDING,
	type OneBotTransport,
	type OneBotTransportFactory,
} from "@tsukaima-plugin/onebot-napcat";
import { createApp } from "../src/app.ts";

type RecordedAction = { readonly action: string; readonly params: Record<string, unknown> };
type Segment = { readonly type?: unknown; readonly data?: Record<string, unknown> };

const createOneBotTransportSpy = () => {
	const actions: RecordedAction[] = [];
	const connections: Array<{ emitOpen: () => void }> = [];
	let messageId = 9_000;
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
				messageId += 1;
				queueMicrotask(() => {
					listeners.get("message")?.(
						JSON.stringify({ data: { message_id: messageId }, echo: parsed.echo, retcode: 0 }),
					);
				});
			},
		};
	};
	return { actions, connections, createTransport };
};

const textOf = (params: Record<string, unknown>): string => {
	const message = params.message;
	if (!Array.isArray(message)) return "";
	return message
		.filter((segment): segment is Segment => typeof segment === "object" && segment !== null)
		.filter((segment) => segment.type === "text")
		.map((segment) => {
			const text = segment.data?.text;
			return typeof text === "string" ? text : "";
		})
		.join("");
};

type Harness = {
	readonly lifecycle: ReturnType<typeof createApp>["lifecycle"];
	readonly onebot: ReturnType<typeof createOneBotTransportSpy>;
};

let directory: string;
let harness: Harness;

beforeAll(async () => {
	directory = await fs.mkdtemp(join(tmpdir(), "tsukaima-emoji-guardrail-"));
	const onebot = createOneBotTransportSpy();
	const { lifecycle } = createApp(
		{
			TSUKAIMA_DATA_DIR: directory,
			TSUKAIMA_ONEBOT_WS_URL: "ws://napcat.test:3001",
			TSUKAIMA_PORT: "7420",
			TSUKAIMA_WEB_ORIGIN: "http://127.0.0.1:7421",
		},
		{
			pluginBindings: new Map([[ONEBOT_TRANSPORT_FACTORY_BINDING, onebot.createTransport]]),
		},
	);
	await lifecycle.start();
	onebot.connections[0]?.emitOpen();
	harness = { lifecycle, onebot };
});

afterAll(async () => {
	await harness.lifecycle.stop();
	await fs.rm(directory, { force: true, recursive: true });
});

const database = () => {
	const db = harness.lifecycle.domainDatabase;
	if (db === undefined) throw new Error("Domain database is not ready");
	return db;
};

async function createExternalPrivateSession(peerId: string) {
	const db = database();
	const durableConversationId = `durable-${randomUUID()}`;
	const chatId = randomUUID();
	const sessionId = randomUUID();
	const now = new Date().toISOString();
	await db.insert(chatObjects).values({
		channelId: "onebot",
		createdAt: now,
		id: chatId,
		kind: "private",
		platformConversationId: peerId,
		title: `Synthetic ${peerId}`,
		updatedAt: now,
	});
	await db.insert(conversations).values({
		channelId: "onebot",
		chatObjectId: chatId,
		createdAt: now,
		durableConversationId,
		id: sessionId,
		isReceiving: 1,
		kind: "private",
		platformConversationId: peerId,
		title: "Synthetic private session",
		updatedAt: now,
	});
	return { chatId, durableConversationId, sessionId };
}

const outboundRows = async (sessionId: string) =>
	await database()
		.select({ contentText: messages.contentText, partsJson: messages.partsJson })
		.from(messages)
		.where(and(eq(messages.conversationId, sessionId), eq(messages.direction, "outbound")));

const privateSends = () =>
	harness.onebot.actions.filter((action) => action.action === "send_private_msg");

const lastPrivateText = (): string | undefined => {
	const last = privateSends().at(-1);
	return last === undefined ? undefined : textOf(last.params);
};

const slowPacingOff = async (sessionId: string) => {
	await harness.lifecycle.conversationPolicy.update({
		conversationId: sessionId,
		policy: { pacing: { replyDelayEnabled: false, sendIntervalMs: 0 } },
		scope: "conversation",
	});
};

describe("outbound Unicode emoji guardrail", () => {
	test("final reply strips emoji and suppresses emoji-only answers", async () => {
		const session = await createExternalPrivateSession("peer-final");
		await slowPacingOff(session.sessionId);
		const dispatcher = harness.lifecycle.replyDispatcher;
		harness.onebot.actions.splice(0);

		dispatcher.beginTurn(session.durableConversationId);
		const sent = await dispatcher.handleAnswer({
			activityId: "activity-final",
			conversationId: session.durableConversationId,
			entryId: "entry-final",
			text: "好的😄马上看😏",
		});
		expect(sent).toMatchObject({ deliveryStatus: "sent", text: "好的马上看" });
		expect(lastPrivateText()).toBe("好的马上看");

		harness.onebot.actions.splice(0);
		dispatcher.beginTurn(session.durableConversationId);
		const skipped = await dispatcher.handleAnswer({
			activityId: "activity-final-emoji",
			conversationId: session.durableConversationId,
			entryId: "entry-final-emoji",
			text: "😄😏✨",
		});
		expect(skipped).toMatchObject({ deliveryStatus: "skipped", reason: "empty_output" });
		expect(privateSends()).toHaveLength(0);
		expect((await outboundRows(session.sessionId)).map((row) => row.contentText)).toEqual([
			"好的马上看",
		]);
	});

	test("streamed line flush strips emoji and suppresses emoji-only lines", async () => {
		const session = await createExternalPrivateSession("peer-stream");
		await slowPacingOff(session.sessionId);
		const dispatcher = harness.lifecycle.replyDispatcher;
		harness.onebot.actions.splice(0);

		const mixed = await dispatcher.handleNarration({
			conversationId: session.durableConversationId,
			kind: "stream-line",
			narrationId: "stream-mixed",
			text: "进展😄",
			toolNames: [],
		});
		expect(mixed).toMatchObject({ deliveryStatus: "sent", text: "进展" });
		expect(lastPrivateText()).toBe("进展");

		const before = privateSends().length;
		const emojiOnly = await dispatcher.handleNarration({
			conversationId: session.durableConversationId,
			kind: "stream-line",
			narrationId: "stream-emoji-only",
			text: "😏😏",
			toolNames: [],
		});
		expect(emojiOnly).toMatchObject({ deliveryStatus: "skipped", reason: "empty_output" });
		expect(privateSends()).toHaveLength(before);
	});

	test("mid-turn narration strips emoji", async () => {
		const session = await createExternalPrivateSession("peer-narration");
		await slowPacingOff(session.sessionId);
		const dispatcher = harness.lifecycle.replyDispatcher;
		harness.onebot.actions.splice(0);

		const outcome = await dispatcher.handleNarration({
			conversationId: session.durableConversationId,
			kind: "tool-preamble",
			narrationId: "preamble-1",
			text: "正在处理😄稍等",
			toolNames: ["synthetic.tool"],
		});
		expect(outcome).toMatchObject({ deliveryStatus: "sent", text: "正在处理稍等" });
		expect(lastPrivateText()).toBe("正在处理稍等");
	});

	test("fast-lane busy interjection strips emoji", async () => {
		const session = await createExternalPrivateSession("peer-interject");
		await slowPacingOff(session.sessionId);
		const dispatcher = harness.lifecycle.replyDispatcher;
		harness.onebot.actions.splice(0);

		const outcome = await dispatcher.handleFastLaneReply({
			conversationId: session.durableConversationId,
			interjectId: "interject-1",
			text: "稍等😏",
		});
		expect(outcome).toMatchObject({ deliveryStatus: "sent", text: "稍等" });
		expect(lastPrivateText()).toBe("稍等");
	});

	test("OutboundService strips emoji, drops emoji-only sends, and keeps stickers untouched", async () => {
		const session = await createExternalPrivateSession("peer-outbound");
		await slowPacingOff(session.sessionId);
		const target = {
			channelId: "onebot",
			kind: "private" as const,
			platformConversationId: "peer-outbound",
		};

		harness.onebot.actions.splice(0);
		const sent = await harness.lifecycle.outbound.send("onebot-napcat", {
			originConversationId: session.durableConversationId,
			parts: [{ text: "表情😄", type: "text" }],
			target,
		});
		expect(sent.platformMessageId).toBeDefined();
		expect(lastPrivateText()).toBe("表情");

		harness.onebot.actions.splice(0);
		const rowsBefore = await outboundRows(session.sessionId);
		const dropped = await harness.lifecycle.outbound.send("onebot-napcat", {
			originConversationId: session.durableConversationId,
			parts: [{ text: "😄😏", type: "text" }],
			target,
		});
		expect(dropped).toEqual({});
		expect(privateSends()).toHaveLength(0);
		expect((await outboundRows(session.sessionId)).length).toBe(rowsBefore.length);

		harness.onebot.actions.splice(0);
		const stickerResult = await harness.lifecycle.outbound.send("onebot-napcat", {
			originConversationId: session.durableConversationId,
			parts: [
				{ channelRef: "sticker-file", type: "sticker" },
				{ text: "😄", type: "text" },
			],
			target,
		});
		expect(stickerResult.platformMessageId).toBeDefined();
		const stickerSend = privateSends().at(-1);
		const segments = stickerSend?.params.message;
		expect(Array.isArray(segments)).toBe(true);
		expect((segments as readonly Segment[]).some((segment) => segment.type === "text")).toBe(false);
		expect(segments).toEqual([
			expect.objectContaining({
				data: expect.objectContaining({ file: "sticker-file" }),
				type: "image",
			}),
		]);
		const rows = await outboundRows(session.sessionId);
		expect(JSON.parse(rows.at(-1)?.partsJson ?? "[]")).toEqual([
			{ channelRef: "sticker-file", type: "sticker" },
		]);
	});

	test("explicit emojiPolicy allow preserves emoji in final replies and direct sends", async () => {
		const session = await createExternalPrivateSession("peer-allow");
		await harness.lifecycle.conversationPolicy.update({
			conversationId: session.sessionId,
			policy: {
				pacing: { emojiPolicy: "allow", replyDelayEnabled: false, sendIntervalMs: 0 },
			},
			scope: "conversation",
		});
		const dispatcher = harness.lifecycle.replyDispatcher;

		harness.onebot.actions.splice(0);
		dispatcher.beginTurn(session.durableConversationId);
		const reply = await dispatcher.handleAnswer({
			activityId: "activity-allow",
			conversationId: session.durableConversationId,
			entryId: "entry-allow",
			text: "开心😄",
		});
		expect(reply).toMatchObject({ deliveryStatus: "sent", text: "开心😄" });
		expect(lastPrivateText()).toBe("开心😄");

		harness.onebot.actions.splice(0);
		const direct = await harness.lifecycle.outbound.send("onebot-napcat", {
			originConversationId: session.durableConversationId,
			parts: [{ text: "继续😏", type: "text" }],
			target: {
				channelId: "onebot",
				kind: "private",
				platformConversationId: "peer-allow",
			},
		});
		expect(direct.platformMessageId).toBeDefined();
		expect(lastPrivateText()).toBe("继续😏");
	});
});
