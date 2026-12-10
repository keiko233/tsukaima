import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	chatObjects,
	conversationRunSegments,
	conversationRuns,
	conversations,
	messages,
	migrateDomainDatabase,
	openDomainDatabase,
} from "@tsukaima/db";
import { resolveReplyQuoteTarget } from "../src/services/reply-quote-target.ts";

describe("resolveReplyQuoteTarget", () => {
	test("prefers the turn trigger message over newer ambient inbound messages", async () => {
		const dir = mkdtempSync(join(tmpdir(), "tsukaima-quote-target-"));
		const database = await openDomainDatabase(join(dir, "test.db"));
		migrateDomainDatabase(database);
		try {
			const now = new Date().toISOString();
			await database.insert(chatObjects).values({
				channelId: "onebot",
				createdAt: now,
				id: "chat-1",
				kind: "group",
				platformConversationId: "20001",
				title: "Group Test",
				updatedAt: now,
			});
			await database.insert(conversations).values({
				chatObjectId: "chat-1",
				createdAt: now,
				durableConversationId: "durable-1",
				id: "sess-1",
				kind: "group",
				updatedAt: now,
			});
			await database.insert(messages).values([
				{
					chatObjectId: "chat-1",
					contentText: "question to answer",
					conversationId: "sess-1",
					direction: "inbound",
					id: "in-trigger",
					ingestedAt: "2026-01-01T00:00:01.000Z",
					kind: "onebot-v11",
					occurredAt: "2026-01-01T00:00:01.000Z",
					platformMessageId: "111111",
					seq: 1,
					updatedAt: now,
				},
				{
					chatObjectId: "chat-1",
					contentText: "unrelated ambient chatter",
					conversationId: "sess-1",
					direction: "inbound",
					id: "in-ambient",
					ingestedAt: "2026-01-01T00:00:02.000Z",
					kind: "onebot-v11",
					occurredAt: "2026-01-01T00:00:02.000Z",
					platformMessageId: "222222",
					seq: 2,
					updatedAt: now,
				},
			]);
			await database.insert(conversationRuns).values({
				conversationId: "sess-1",
				durableRunKey: "run-1",
				id: "run-1",
				seq: 1,
				startedAt: now,
				status: "running",
				triggerMessageId: "in-trigger",
				updatedAt: now,
			});
			await database.insert(conversationRunSegments).values({
				conversationId: "sess-1",
				id: "seg-1",
				runId: "run-1",
				segmentIndex: 0,
				seq: 1,
				startedAt: now,
				status: "running",
				triggerKind: "initial",
				triggerMessageId: "in-trigger",
				updatedAt: now,
			});
			await database.insert(messages).values({
				chatObjectId: "chat-1",
				contentText: "answer",
				conversationId: "sess-1",
				direction: "outbound",
				id: "out-1",
				ingestedAt: "2026-01-01T00:00:03.000Z",
				kind: "onebot-v11",
				occurredAt: "2026-01-01T00:00:03.000Z",
				runId: "run-1",
				segmentIndex: 0,
				seq: 3,
				updatedAt: now,
			});

			expect(await resolveReplyQuoteTarget(database, "sess-1", "out-1")).toBe("111111");
			expect(await resolveReplyQuoteTarget(database, "sess-1")).toBe("222222");
		} finally {
			database.$client.close();
			rmSync(dir, { force: true, recursive: true });
		}
	});
});
