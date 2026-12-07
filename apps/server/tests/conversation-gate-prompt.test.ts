import { describe, expect, test } from "bun:test";
import { defaultConversationGatePolicy } from "@tsukaima/contracts";
import { buildUndirectedGroupPrompt } from "../src/services/conversation-gate.ts";

const policy = { ...defaultConversationGatePolicy, enabled: true };

describe("buildUndirectedGroupPrompt", () => {
	test("keeps default-to-skip but allows landing a running meme", () => {
		const prompt = buildUndirectedGroupPrompt({
			conversationId: "session-1",
			messageText: "so that is the plan",
			policy,
			requireDirectAddress: false,
			senderName: "Member",
		});

		expect(prompt).toContain("Default to SKIP");
		expect(prompt).toContain("running a meme, copypasta, call-and-response bit, or punchline");
		expect(prompt).toContain("one short line or sticker");
		// Joining in must never turn into explaining the meme or asking what it means.
		expect(prompt).toContain("Do not choose REPLY merely to explain a meme");
	});

	test("direct-address mode is unchanged", () => {
		const prompt = buildUndirectedGroupPrompt({
			assistantAliases: ["Synthetic Bot"],
			conversationId: "session-1",
			messageText: "what do you think?",
			policy,
			requireDirectAddress: true,
			senderName: "Member",
		});

		expect(prompt).toContain("Assistant names/aliases: Synthetic Bot");
		expect(prompt).toContain("Choose REPLY if the latest speaker is addressing the assistant");
		expect(prompt).not.toContain("Default to SKIP");
	});
});
