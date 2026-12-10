import { describe, expect, test } from "bun:test";
import type { PluginConversationsApi } from "@tsukaima/sdk";
import { cleanMessageId, resolvePlatformMessageId } from "./message-ref.ts";

describe("OneBot message reference resolution", () => {
	test("cleanMessageId strips [msg:<id>] and msg:<id> wrappers", () => {
		expect(cleanMessageId("[msg:847821367]")).toBe("847821367");
		expect(cleanMessageId("msg:847821367")).toBe("847821367");
		expect(cleanMessageId(" 847821367 ")).toBe("847821367");
	});

	test("resolvePlatformMessageId maps internal conversation message ids to platformMessageId", async () => {
		const conversations = {
			recentMessages: async () => [
				{ id: "uuid-msg-1", parts: [], platformMessageId: "847821367" },
				{ id: "uuid-msg-2", parts: [], platformMessageId: null },
			],
		} as unknown as PluginConversationsApi;

		expect(await resolvePlatformMessageId("[msg:uuid-msg-1]", conversations, "conv-1")).toBe(
			"847821367",
		);
		expect(await resolvePlatformMessageId("[msg:99999]", conversations, "conv-1")).toBe("99999");
		expect(await resolvePlatformMessageId("[msg:]", conversations, "conv-1")).toBeUndefined();
		expect(await resolvePlatformMessageId("   ", conversations, "conv-1")).toBeUndefined();
	});
});
