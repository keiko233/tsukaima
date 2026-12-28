import { describe, expect, mock, test } from "bun:test";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderToStaticMarkup } from "react-dom/server";

mock.module("@/paraglide/messages", () => ({
	m: new Proxy(
		{},
		{
			get: (_target, prop) => (params?: Record<string, unknown>) =>
				params === undefined ? String(prop) : `${String(prop)}:${JSON.stringify(params)}`,
		},
	),
}));

const hadLocation = "location" in globalThis;
const prevLocation = globalThis.location;
if (!hadLocation || prevLocation === undefined) {
	Object.defineProperty(globalThis, "location", {
		configurable: true,
		value: { origin: "http://127.0.0.1:7421" },
	});
}
const { createTsukaimaConnection } = await import("@/lib/tanstack-ai/tsukaima-connection");
const { PersonaVoiceFields, normalizePersonaVoiceDraft, samePersonaVoice } =
	await import("./persona-voice-fields");
if (!hadLocation) {
	Reflect.deleteProperty(globalThis, "location");
}

describe("PersonaVoiceFields normalization and SSR", () => {
	test("normalizes empty voice drafts to null and clamps speaking speed", () => {
		expect(normalizePersonaVoiceDraft(undefined)).toBeNull();
		expect(
			normalizePersonaVoiceDraft({
				autoReplyMode: "inherit",
				voiceProfileId: "   ",
			}),
		).toBeNull();
		expect(
			normalizePersonaVoiceDraft({
				autoReplyMode: "mirror-audio",
				defaultEmotion: "happy",
				speed: 4.8,
				voiceProfileId: "keiko-v1",
			}),
		).toEqual({
			autoReplyMode: "mirror-audio",
			defaultEmotion: "happy",
			speed: 3,
			voiceProfileId: "keiko-v1",
		});
		expect(samePersonaVoice({ autoReplyMode: "inherit", voiceProfileId: null }, undefined)).toBe(
			true,
		);
	});

	test("renders PersonaVoiceFields controls cleanly in SSR", () => {
		const queryClient = new QueryClient();
		const html = renderToStaticMarkup(
			<QueryClientProvider client={queryClient}>
				<PersonaVoiceFields
					value={{
						autoReplyMode: "mirror-audio",
						defaultEmotion: "calm",
						speed: 1.1,
						voiceProfileId: "amiya",
					}}
					onChange={() => {}}
				/>
			</QueryClientProvider>,
		);
		expect(html).toContain("1.1");
		expect(html).toContain("persona_voice_mode_mirror");
	});

	test("forwards audio MessageParts through createTsukaimaConnection.send", async () => {
		const captured: unknown[] = [];
		const connection = createTsukaimaConnection("session-voice-1", {
			abort: async () => ({ cancelledPendingOutput: false, ok: true as const }),
			fetchMessages: async () => ({ messages: [], nextCursor: null, runSegments: [] }),
			getHarnessLiveTurn: () => undefined,
			sendMessage: async (input) => {
				captured.push(input);
				return {
					contentText: input.text,
					deliveryMode: null,
					deliveryStatus: "accepted",
					direction: "inbound",
					durableEntryId: null,
					id: "msg-1",
					kind: "webui",
					occurredAt: new Date().toISOString(),
					parts: input.parts ?? [{ text: input.text, type: "text" }],
					platformMessageId: null,
					replyToMessageId: null,
					runId: null,
					segmentIndex: null,
					senderDisplayName: "WebUI admin",
					senderExternalId: "webui-admin",
					senderKind: "system",
					seq: 1,
					triggerClassification: "direct",
				};
			},
			subscribeHarnessLiveTurns: () => () => {},
			subscribeSessionStream: () => () => {},
		});

		await connection.send(
			[
				{
					createdAt: new Date(),
					id: "u1",
					parts: [{ content: "你好，听得到我说话吗？", type: "text" }],
					role: "user",
				},
			],
			{
				mode: "steer",
				parts: [
					{
						durationMs: 2_100,
						mediaId: "media-voice-1",
						mimeType: "audio/webm",
						transcript: "你好，听得到我说话吗？",
						transcriptStatus: "ok",
						type: "audio",
					},
				],
			},
			undefined,
			{ runId: "r1", threadId: "session-voice-1" },
		);

		expect(captured).toHaveLength(1);
		expect(captured[0]).toMatchObject({
			parts: [
				{
					durationMs: 2_100,
					mediaId: "media-voice-1",
					mimeType: "audio/webm",
					type: "audio",
				},
			],
			sessionId: "session-voice-1",
			text: "你好，听得到我说话吗？",
		});
	});
});
