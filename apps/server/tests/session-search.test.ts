import { expect, test } from "bun:test";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	chatObjects,
	conversations,
	migrateDomainDatabase,
	openDomainDatabase,
} from "@tsukaima/db";
import { createLogger } from "../src/logging.ts";
import { PromptHookService } from "../src/services/prompt-hooks.ts";
import { SessionMessagingService } from "../src/services/session-messaging.ts";

const at = (minute: number) => new Date(Date.UTC(2026, 0, 1, 0, minute)).toISOString();

test("session search returns the newest sessions and finds old ones beyond 500 active sessions", async () => {
	const root = await fs.mkdtemp(join(tmpdir(), "tsukaima-session-search-"));
	const database = await openDomainDatabase(join(root, "domain.sqlite"));
	try {
		migrateDomainDatabase(database);
		await database.insert(chatObjects).values({
			createdAt: at(0),
			id: "chat-synthetic",
			kind: "webui",
			title: "Synthetic chat",
			updatedAt: at(0),
		});
		const rows = Array.from({ length: 520 }, (_, index) => ({
			chatObjectId: "chat-synthetic",
			createdAt: at(index),
			durableConversationId: `durable-${index}`,
			id: `session-${index}`,
			isReceiving: 0,
			kind: "webui" as const,
			title: index === 3 ? "Oldest needle" : `Demo ${index}`,
			updatedAt: at(index),
		}));
		for (let start = 0; start < rows.length; start += 50) {
			await database.insert(conversations).values(rows.slice(start, start + 50));
		}
		const logger = createLogger({ level: "error" });
		const messaging = new SessionMessagingService({
			database: () => database,
			hooks: new PromptHookService({ database: () => database, logger }),
			host: () => undefined,
			logger,
			policy: { ensureHostPolicy: async () => undefined },
		});

		const newest = await messaging.searchSessions("", 3);
		expect(newest.map((row) => row.id)).toEqual(["session-519", "session-518", "session-517"]);
		const matched = await messaging.searchSessions("NEEDLE", 5);
		expect(matched.map((row) => row.id)).toEqual(["session-3"]);

		await database.insert(chatObjects).values({
			channelId: "onebot",
			createdAt: at(600),
			id: "chat-private-synthetic",
			kind: "private",
			platformConversationId: "10042",
			title: "Synthetic Member",
			updatedAt: at(600),
		});
		await database.insert(conversations).values({
			channelId: "onebot",
			chatObjectId: "chat-private-synthetic",
			createdAt: at(600),
			durableConversationId: "durable-private-10042",
			id: "session-private-10042",
			isReceiving: 1,
			kind: "private",
			platformConversationId: "10042",
			title: "2026-12-29",
			updatedAt: at(600),
		});
		const byPlatformId = await messaging.searchSessions("10042", 5);
		expect(byPlatformId).toEqual([
			expect.objectContaining({
				channelId: "onebot",
				id: "session-private-10042",
				kind: "private",
				platformConversationId: "10042",
			}),
		]);
		const byChannel = await messaging.searchSessions("onebot", 5);
		expect(byChannel.map((row) => row.id)).toEqual(["session-private-10042"]);
	} finally {
		database.$client.close();
		await fs.rm(root, { force: true, recursive: true });
	}
});
