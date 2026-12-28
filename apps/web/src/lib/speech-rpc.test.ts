import { describe, expect, mock, test } from "bun:test";

const calls: Array<{ pluginId: string; method: string; input: unknown }> = [];

mock.module("@/lib/api", () => ({
	client: {},
	orpc: {
		admin: {
			plugins: {
				rpc: {
					call: async (payload: { pluginId: string; method: string; input: unknown }) => {
						calls.push(payload);
						return { conversationBindings: [], profiles: [] };
					},
				},
			},
		},
	},
}));

const { fetchSpeechSnapshot, setConversationVoiceBinding, SPEECH_PLUGIN_ID, SPEECH_RPC } =
	await import("./speech-rpc");

describe("speech-rpc helper (C10)", () => {
	test("prefixes every speech-generation RPC method with the plugin id", () => {
		for (const method of Object.values(SPEECH_RPC)) {
			expect(method.startsWith(`${SPEECH_PLUGIN_ID}.`)).toBe(true);
		}
	});

	test("calls snapshot and bindings.setConversation with full prefixed names", async () => {
		calls.length = 0;
		await fetchSpeechSnapshot();
		await setConversationVoiceBinding({
			autoReplyMode: "mirror-audio",
			conversationId: "conv-1",
			voiceProfileId: "voice-1",
		});
		expect(calls).toEqual([
			{
				input: {},
				method: "speech-generation.snapshot",
				pluginId: "speech-generation",
			},
			{
				input: {
					autoReplyMode: "mirror-audio",
					conversationId: "conv-1",
					voiceProfileId: "voice-1",
				},
				method: "speech-generation.bindings.setConversation",
				pluginId: "speech-generation",
			},
		]);
	});
});
