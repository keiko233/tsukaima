import { afterEach, describe, expect, test } from "bun:test";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import type { PersonaBinding, PersonaSummary } from "@tsukaima/contracts";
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
	const directory = await fs.mkdtemp(join(tmpdir(), "tsukaima-persona-unbind-"));
	directories.push(directory);
	const { app, auth, lifecycle } = createApp({
		TSUKAIMA_ADMIN_PASSWORD: "synthetic-password",
		TSUKAIMA_ADMIN_USERNAME: "operator",
		TSUKAIMA_DATA_DIR: directory,
		TSUKAIMA_PORT: "7423",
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
	await database.insert(conversations).values({
		chatObjectId: "chat-1",
		createdAt: now,
		durableConversationId: "durable-1",
		id: "session-1",
		isReceiving: 1,
		kind: "group",
		title: "Main Session",
		updatedAt: now,
	});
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

describe("admin.personas.unbind (GAP-05)", () => {
	test("rejects unauthenticated requests", async () => {
		const fixture = await createFixture();
		try {
			const res = await rpc(fixture.app, "admin/personas/unbind", { scope: "global" });
			expect(res.status).toBe(401);
		} finally {
			await fixture.cleanup();
		}
	});

	test("rejects invalid scope inputs including unsupported user scope", async () => {
		const fixture = await createFixture();
		try {
			const missingConv = await rpc(
				fixture.app,
				"admin/personas/unbind",
				{ scope: "conversation" },
				fixture.cookie,
			);
			expect(missingConv.status).toBe(400);

			const missingChat = await rpc(
				fixture.app,
				"admin/personas/unbind",
				{ scope: "chat-object" },
				fixture.cookie,
			);
			expect(missingChat.status).toBe(400);

			const missingKind = await rpc(
				fixture.app,
				"admin/personas/unbind",
				{ scope: "chat-kind" },
				fixture.cookie,
			);
			expect(missingKind.status).toBe(400);

			const userScope = await rpc(
				fixture.app,
				"admin/personas/unbind",
				{ scope: "user", userId: "user-1" },
				fixture.cookie,
			);
			expect(userScope.status).toBe(400);
		} finally {
			await fixture.cleanup();
		}
	});

	test("unbinds global, chat-kind, chat-object, and conversation bindings idempotently and audits", async () => {
		const fixture = await createFixture();
		try {
			const created = await rpc<PersonaSummary>(
				fixture.app,
				"admin/personas/upsert",
				{
					name: "Synthetic Persona",
					prompt: "Speak clearly.",
					summary: "Test persona",
				},
				fixture.cookie,
			);
			expect(created.status).toBe(200);
			const personaId = created.body.id;

			await rpc(
				fixture.app,
				"admin/personas/bindPersona",
				{ personaId, scope: "global" },
				fixture.cookie,
			);
			await rpc(
				fixture.app,
				"admin/personas/bindPersona",
				{ chatKind: "group", personaId, scope: "chat-kind" },
				fixture.cookie,
			);
			await rpc(
				fixture.app,
				"admin/personas/bindPersona",
				{ chatObjectId: "chat-1", personaId, scope: "chat-object" },
				fixture.cookie,
			);
			await rpc(
				fixture.app,
				"admin/personas/bindPersona",
				{ conversationId: "session-1", personaId, scope: "conversation" },
				fixture.cookie,
			);

			const before = await rpc<PersonaBinding[]>(
				fixture.app,
				"admin/personas/bindings",
				{},
				fixture.cookie,
			);
			expect(before.body).toHaveLength(4);

			const unbindConv = await rpc<{ ok: true }>(
				fixture.app,
				"admin/personas/unbind",
				{ conversationId: "session-1", scope: "conversation" },
				fixture.cookie,
			);
			expect(unbindConv.status).toBe(200);
			expect(unbindConv.body).toEqual({ ok: true });

			// Idempotent second unbind
			const unbindConvAgain = await rpc<{ ok: true }>(
				fixture.app,
				"admin/personas/unbind",
				{ conversationId: "session-1", scope: "conversation" },
				fixture.cookie,
			);
			expect(unbindConvAgain.status).toBe(200);
			expect(unbindConvAgain.body).toEqual({ ok: true });

			await rpc(
				fixture.app,
				"admin/personas/unbind",
				{ chatObjectId: "chat-1", scope: "chat-object" },
				fixture.cookie,
			);
			await rpc(
				fixture.app,
				"admin/personas/unbind",
				{ chatKind: "group", scope: "chat-kind" },
				fixture.cookie,
			);
			await rpc(fixture.app, "admin/personas/unbind", { scope: "global" }, fixture.cookie);

			const after = await rpc<PersonaBinding[]>(
				fixture.app,
				"admin/personas/bindings",
				{},
				fixture.cookie,
			);
			expect(after.body).toEqual([]);

			const auditRows = await fixture.database
				.select()
				.from(auditLog)
				.where(eq(auditLog.action, "persona.unbind"));
			expect(auditRows).toHaveLength(5);
			const payloads = auditRows.map((row) => JSON.parse(row.payloadJson!));
			expect(payloads[0]).toMatchObject({
				conversationId: "session-1",
				deactivated: 1,
				scope: "conversation",
			});
			expect(payloads[1]).toMatchObject({
				conversationId: "session-1",
				deactivated: 0,
				scope: "conversation",
			});
			expect(payloads[2]).toMatchObject({
				chatObjectId: "chat-1",
				deactivated: 1,
				scope: "chat-object",
			});
			expect(payloads[3]).toMatchObject({
				chatKind: "group",
				deactivated: 1,
				scope: "chat-kind",
			});
			expect(payloads[4]).toMatchObject({
				deactivated: 1,
				scope: "global",
			});
		} finally {
			await fixture.cleanup();
		}
	});
});
