import { afterEach, describe, expect, test } from "bun:test";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import type { ConversationPolicyView, PolicyRevision } from "@tsukaima/contracts";
import { auditLog, chatObjects, conversations } from "@tsukaima/db";
import { createApp } from "../src/app.ts";
import { signIn } from "./test-auth.ts";

const directories: string[] = [];

afterEach(async () => {
	await Promise.all(
		directories.splice(0).map((dir) => fs.rm(dir, { force: true, recursive: true })),
	);
});

async function createFixture() {
	const directory = await fs.mkdtemp(join(tmpdir(), "tsukaima-policy-reset-"));
	directories.push(directory);
	const { app, auth, lifecycle } = createApp({
		TSUKAIMA_ADMIN_PASSWORD: "synthetic-password",
		TSUKAIMA_ADMIN_USERNAME: "operator",
		TSUKAIMA_DATA_DIR: directory,
		TSUKAIMA_PORT: "7422",
	});
	await lifecycle.start();
	const database = lifecycle.domainDatabase!;
	const now = new Date().toISOString();
	await database.insert(chatObjects).values({
		createdAt: now,
		id: "chat-1",
		kind: "group",
		platformConversationId: "group-1",
		title: "Test Group",
		updatedAt: now,
	});
	await database.insert(conversations).values([
		{
			chatObjectId: "chat-1",
			createdAt: now,
			durableConversationId: "durable-1",
			id: "session-1",
			isReceiving: 1,
			kind: "group",
			title: "Main Session",
			updatedAt: now,
		},
		{
			chatObjectId: "chat-1",
			createdAt: now,
			durableConversationId: "durable-2",
			id: "session-2",
			isReceiving: 0,
			kind: "group",
			title: "Side Session",
			updatedAt: now,
		},
	]);
	const cookie = await signIn(app, "operator", "synthetic-password");
	return {
		app,
		cleanup: async () => {
			auth.stop();
			await lifecycle.stop();
		},
		cookie,
		database,
		lifecycle,
	};
}

async function rpc<T = Record<string, unknown>>(
	app: ReturnType<typeof createApp>["app"],
	path: string,
	input: unknown,
	cookie?: string,
): Promise<{ readonly body: T; readonly status: number }> {
	const response = await app.handle(
		new Request(`http://localhost/rpc/${path}`, {
			body: JSON.stringify(input === undefined ? {} : { json: input }),
			headers: {
				"content-type": "application/json",
				...(cookie === undefined ? {} : { cookie }),
			},
			method: "POST",
		}),
	);
	const envelope = (await response.json()) as { json?: unknown };
	return { body: (envelope.json ?? envelope) as T, status: response.status };
}

describe("admin.policies.reset (GAP-04)", () => {
	test("rejects unauthenticated requests", async () => {
		const fixture = await createFixture();
		try {
			const res = await rpc(fixture.app, "admin/policies/reset", {
				conversationId: "session-1",
			});
			expect(res.status).toBe(401);
		} finally {
			await fixture.cleanup();
		}
	});

	test("rejects invalid and unknown conversation ids", async () => {
		const fixture = await createFixture();
		try {
			const empty = await rpc(
				fixture.app,
				"admin/policies/reset",
				{ conversationId: "   " },
				fixture.cookie,
			);
			expect(empty.status).toBe(400);

			const extra = await rpc(
				fixture.app,
				"admin/policies/reset",
				{ conversationId: "session-1", unexpected: true },
				fixture.cookie,
			);
			expect(extra.status).toBe(400);

			const missing = await rpc(
				fixture.app,
				"admin/policies/reset",
				{ conversationId: "does-not-exist" },
				fixture.cookie,
			);
			expect(missing.status).toBe(404);
		} finally {
			await fixture.cleanup();
		}
	});

	test("resets override to global, keeps revision history, exposes overridden list, is idempotent, and audits", async () => {
		const fixture = await createFixture();
		try {
			const globalUpdate = await rpc<ConversationPolicyView>(
				fixture.app,
				"admin/policies/update",
				{
					policy: { pacing: { maxRepliesPerMinute: 7 } },
					scope: "global",
				},
				fixture.cookie,
			);
			expect(globalUpdate.status).toBe(200);
			expect(globalUpdate.body.overridden).toEqual([]);

			const convUpdate = await rpc<ConversationPolicyView>(
				fixture.app,
				"admin/policies/update",
				{
					conversationId: "session-1",
					policy: { pacing: { maxRepliesPerMinute: 2 } },
					scope: "conversation",
				},
				fixture.cookie,
			);
			expect(convUpdate.status).toBe(200);
			expect(convUpdate.body.source.scope).toBe("conversation");
			expect(convUpdate.body.policy.pacing.maxRepliesPerMinute).toBe(2);
			expect(convUpdate.body.overridden).toEqual([
				{ conversationId: "session-1", title: "Main Session" },
			]);

			const globalView = await rpc<ConversationPolicyView>(
				fixture.app,
				"admin/policies/get",
				{},
				fixture.cookie,
			);
			expect(globalView.status).toBe(200);
			expect(globalView.body.overridden).toEqual([
				{ conversationId: "session-1", title: "Main Session" },
			]);

			const reset1 = await rpc<{ ok: true }>(
				fixture.app,
				"admin/policies/reset",
				{ conversationId: "session-1" },
				fixture.cookie,
			);
			expect(reset1.status).toBe(200);
			expect(reset1.body).toEqual({ ok: true });

			// Conversation now follows the global policy again.
			const afterView = await rpc<ConversationPolicyView>(
				fixture.app,
				"admin/policies/get",
				{ conversationId: "session-1" },
				fixture.cookie,
			);
			expect(afterView.status).toBe(200);
			expect(afterView.body.source.scope).toBe("global");
			expect(afterView.body.conversation).toBeNull();
			expect(afterView.body.policy.pacing.maxRepliesPerMinute).toBe(7);
			expect(afterView.body.overridden).toEqual([]);

			// Revision history is preserved, marked inactive.
			const history = await rpc<PolicyRevision[]>(
				fixture.app,
				"admin/policies/history",
				{ conversationId: "session-1", scope: "conversation" },
				fixture.cookie,
			);
			expect(history.status).toBe(200);
			expect(history.body).toHaveLength(1);
			expect(history.body[0]?.isActive).toBe(false);
			expect(history.body[0]?.policy.pacing.maxRepliesPerMinute).toBe(2);

			// Subsequent global policy changes propagate immediately to the reset conversation.
			await rpc(
				fixture.app,
				"admin/policies/update",
				{
					policy: { pacing: { maxRepliesPerMinute: 9 } },
					scope: "global",
				},
				fixture.cookie,
			);
			const afterGlobalChange = await rpc<ConversationPolicyView>(
				fixture.app,
				"admin/policies/get",
				{ conversationId: "session-1" },
				fixture.cookie,
			);
			expect(afterGlobalChange.body.source.scope).toBe("global");
			expect(afterGlobalChange.body.policy.pacing.maxRepliesPerMinute).toBe(9);

			// Idempotent second reset succeeds and records hadOverride: false.
			const reset2 = await rpc<{ ok: true }>(
				fixture.app,
				"admin/policies/reset",
				{ conversationId: "session-1" },
				fixture.cookie,
			);
			expect(reset2.status).toBe(200);
			expect(reset2.body).toEqual({ ok: true });

			const auditRows = await fixture.database
				.select()
				.from(auditLog)
				.where(eq(auditLog.action, "policy.reset"));
			expect(auditRows).toHaveLength(2);
			expect(JSON.parse(auditRows[0]!.payloadJson!)).toMatchObject({
				conversationId: "session-1",
				hadOverride: true,
			});
			expect(JSON.parse(auditRows[1]!.payloadJson!)).toMatchObject({
				conversationId: "session-1",
				hadOverride: false,
			});
		} finally {
			await fixture.cleanup();
		}
	});
});
