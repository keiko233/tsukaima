import { describe, test } from "bun:test";
import { memoryPersistence } from "@tanstack/ai-persistence";
import { TanStackConversationHost } from "./harness/index.ts";

const envelope = (id: string, text: string) => ({
	channelId: "test",
	channelKind: "webui" as const,
	conversationKey: { kind: "webui" as const },
	id,
	mentions: [],
	parts: [{ text, type: "text" as const }],
	sender: { displayName: "Tester", id: "user-1", platformId: "user-1" },
	source: { timestampMs: 1 },
});

describe("host", () => {
	test("works", async () => {
		const host = new TanStackConversationHost({ persistence: memoryPersistence() });
		try {
			const conversationId = await host.createConversation();
			const first = await host.append({
				conversationId,
				envelope: envelope("m1", "hello"),
				submittedAtMs: 1,
			});
			console.log("first", first);
			const second = await host.append({
				conversationId,
				envelope: envelope("m2", "world"),
				submittedAtMs: 2,
			});
			console.log("second", second);
			const third = await host.append({
				conversationId,
				envelope: envelope("m3", "steer"),
				submittedAtMs: 3,
				whenBusy: "steer",
			});
			console.log("third", third);
			const fourth = await host.append({
				conversationId,
				envelope: envelope("m4", "follow-up"),
				submittedAtMs: 4,
				whenBusy: "follow-up",
			});
			console.log("fourth", fourth);
		} finally {
			await host.close();
		}
	});
});
