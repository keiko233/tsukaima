import { describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	conversations,
	identities,
	messages,
	migrateDomainDatabase,
	openDomainDatabase,
	users,
	type TsukaimaDatabase,
} from "@tsukaima/db";
import { resolveCanonicalGoalOwnerUserId } from "../src/services/goals/goal-owner-resolution.ts";

const NOW = "2026-01-01T00:00:00.000Z";

async function withTestDatabase(
	run: (database: TsukaimaDatabase) => void | Promise<void>,
): Promise<void> {
	const dir = await mkdtemp(join(tmpdir(), "tsukaima-goal-owner-"));
	let database: TsukaimaDatabase | undefined;
	try {
		database = await openDomainDatabase(join(dir, "domain.sqlite"));
		migrateDomainDatabase(database);
		await run(database);
	} finally {
		database?.$client.close();
		await rm(dir, { force: true, recursive: true });
	}
}

function seedUser(database: TsukaimaDatabase, id: string, displayName = "Test Admin"): void {
	database.insert(users).values({ displayName, id, kind: "human" }).run();
}

function seedIdentity(
	database: TsukaimaDatabase,
	input: {
		readonly canonicalUserId: string;
		readonly channelId: string;
		readonly externalId: string;
	},
): void {
	database
		.insert(identities)
		.values({
			canonicalUserId: input.canonicalUserId,
			createdAt: NOW,
			displayName: "Test Admin",
			externalId: input.externalId,
			id: `identity-${input.channelId}-${input.externalId}`,
			kind: "user",
			platform: "onebot-napcat",
			platformAccountId: input.channelId,
			updatedAt: NOW,
		})
		.run();
}

function seedConversation(
	database: TsukaimaDatabase,
	id: string,
	kind: "private" | "webui" = "private",
): void {
	database
		.insert(conversations)
		.values({
			createdAt: NOW,
			durableConversationId: `durable-${id}`,
			id,
			kind,
			status: "active",
			updatedAt: NOW,
		})
		.run();
}

function seedMessage(
	database: TsukaimaDatabase,
	input: {
		readonly conversationId: string;
		readonly direction?: "inbound" | "outbound" | "system";
		readonly id: string;
		readonly occurredAt: string;
		readonly senderUserId: string;
	},
): void {
	database
		.insert(messages)
		.values({
			contentText: "Synthetic message",
			conversationId: input.conversationId,
			direction: input.direction ?? "inbound",
			id: input.id,
			kind: "chat",
			occurredAt: input.occurredAt,
			senderExternalId: input.senderUserId,
			senderUserId: input.senderUserId,
		})
		.run();
}

describe("Goal canonical owner resolution", () => {
	test("resolves the canonical user from a channel-scoped identity", async () => {
		await withTestDatabase(async (database) => {
			seedUser(database, "user-10001");
			seedIdentity(database, {
				canonicalUserId: "user-10001",
				channelId: "onebot",
				externalId: "10001",
			});

			await expect(
				resolveCanonicalGoalOwnerUserId(() => database, {
					channelId: "onebot",
					platformId: "10001",
				}),
			).resolves.toBe("user-10001");
			await expect(
				resolveCanonicalGoalOwnerUserId(() => database, {
					channelId: "telegram",
					platformId: "10001",
				}),
			).resolves.toBeUndefined();
		});
	});

	test("returns undefined for an unknown platform id", async () => {
		await withTestDatabase(async (database) => {
			seedUser(database, "user-10001");
			await expect(
				resolveCanonicalGoalOwnerUserId(() => database, { platformId: "99999" }),
			).resolves.toBeUndefined();
		});
	});

	test("falls back to the most recent existing inbound message sender", async () => {
		await withTestDatabase(async (database) => {
			seedUser(database, "user-10001");
			seedUser(database, "user-20001", "Test Member");
			seedConversation(database, "sess-owner-chat");
			seedMessage(database, {
				conversationId: "sess-owner-chat",
				id: "message-1",
				occurredAt: "2026-01-01T00:00:01.000Z",
				senderUserId: "user-10001",
			});
			seedMessage(database, {
				conversationId: "sess-owner-chat",
				id: "message-2",
				occurredAt: "2026-01-01T00:00:02.000Z",
				senderUserId: "user-20001",
			});
			seedMessage(database, {
				conversationId: "sess-owner-chat",
				direction: "outbound",
				id: "message-3",
				occurredAt: "2026-01-01T00:00:03.000Z",
				senderUserId: "user-10001",
			});

			await expect(
				resolveCanonicalGoalOwnerUserId(() => database, {
					chatKind: "private",
					platformId: "unknown-platform-id",
					sessionId: "sess-owner-chat",
				}),
			).resolves.toBe("user-20001");
		});
	});

	test("never falls back to the latest inbound sender outside a private chat", async () => {
		await withTestDatabase(async (database) => {
			seedUser(database, "user-20001", "Test Member");
			seedConversation(database, "sess-owner-chat");
			seedMessage(database, {
				conversationId: "sess-owner-chat",
				id: "message-1",
				occurredAt: "2026-01-01T00:00:01.000Z",
				senderUserId: "user-20001",
			});

			for (const chatKind of ["group", undefined]) {
				await expect(
					resolveCanonicalGoalOwnerUserId(() => database, {
						...(chatKind === undefined ? {} : { chatKind }),
						platformId: "unknown-platform-id",
						sessionId: "sess-owner-chat",
					}),
				).resolves.toBeUndefined();
			}
		});
	});

	test("ignores a recent inbound sender that has no users row", async () => {
		await withTestDatabase(async (database) => {
			seedUser(database, "user-10001");
			seedConversation(database, "sess-owner-chat");
			seedMessage(database, {
				conversationId: "sess-owner-chat",
				id: "message-valid",
				occurredAt: "2026-01-01T00:00:01.000Z",
				senderUserId: "user-10001",
			});

			database.$client.run("PRAGMA foreign_keys = OFF");
			try {
				seedMessage(database, {
					conversationId: "sess-owner-chat",
					id: "message-missing-user",
					occurredAt: "2026-01-01T00:00:02.000Z",
					senderUserId: "user-missing",
				});
			} finally {
				database.$client.run("PRAGMA foreign_keys = ON");
			}

			await expect(
				resolveCanonicalGoalOwnerUserId(() => database, {
					chatKind: "private",
					platformId: "unknown-platform-id",
					sessionId: "sess-owner-chat",
				}),
			).resolves.toBe("user-10001");
		});
	});

	test("never resolves the synthetic WebUI admin identity", async () => {
		await withTestDatabase(async (database) => {
			seedUser(database, "webui-admin", "WebUI Admin");
			seedIdentity(database, {
				canonicalUserId: "webui-admin",
				channelId: "webui",
				externalId: "webui-admin",
			});
			seedConversation(database, "sess-webui", "webui");
			seedMessage(database, {
				conversationId: "sess-webui",
				id: "message-webui",
				occurredAt: "2026-01-01T00:00:01.000Z",
				senderUserId: "webui-admin",
			});

			await expect(
				resolveCanonicalGoalOwnerUserId(() => database, {
					channelId: "webui",
					platformId: "webui-admin",
					sessionId: "sess-webui",
				}),
			).resolves.toBeUndefined();
		});
	});

	test("returns undefined when the database is unavailable or throws", async () => {
		await expect(
			resolveCanonicalGoalOwnerUserId(() => undefined, { platformId: "10001" }),
		).resolves.toBeUndefined();
		await expect(
			resolveCanonicalGoalOwnerUserId(
				() => {
					throw new Error("synthetic database failure");
				},
				{ platformId: "10001" },
			),
		).resolves.toBeUndefined();
	});
});
