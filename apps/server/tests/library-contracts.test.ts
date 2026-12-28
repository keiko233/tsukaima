import { afterEach, describe, expect, test } from "bun:test";
import { randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { MemoryRow, MessagePart } from "@tsukaima/contracts";
import { chatObjects, conversations } from "@tsukaima/db";
import { createApp } from "../src/app.ts";
import { signIn } from "./test-auth.ts";

const directories: string[] = [];

afterEach(async () => {
	await Promise.all(
		directories.splice(0).map((directory) => fs.rm(directory, { force: true, recursive: true })),
	);
});

async function createTempDir(prefix: string): Promise<string> {
	const dir = await fs.mkdtemp(join(tmpdir(), prefix));
	directories.push(dir);
	return dir;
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
	const value = (envelope.json ?? envelope) as T;
	return { body: value, status: response.status };
}

function adminEnv(directory: string): Record<string, string> {
	return {
		TSUKAIMA_ADMIN_PASSWORD: "synthetic-library-password",
		TSUKAIMA_ADMIN_USERNAME: "operator",
		TSUKAIMA_DATA_DIR: directory,
		TSUKAIMA_PORT: "7422",
	};
}

describe("library contracts (P-LB-05, P-LB-09, P-LB-12)", () => {
	test("memory.update({ status: 'active' }) restores a revoked memory and clears revokedAt", async () => {
		const dir = await createTempDir("tsukaima-library-memory-undo-");
		const { app, lifecycle } = createApp(adminEnv(dir));
		await lifecycle.start();
		try {
			const cookie = await signIn(app, "operator", "synthetic-library-password");
			const target = await lifecycle.memory.create({
				content: "Synthetic preference for terse release notes.",
				kind: "preference",
				scope: "global",
				status: "active",
				summary: "Prefers terse release notes",
			});
			const sibling = await lifecycle.memory.create({
				content: "Synthetic sibling memory that stays revoked.",
				kind: "fact",
				scope: "global",
				status: "active",
				summary: "Sibling memory",
			});

			const revoked = await rpc<MemoryRow>(
				app,
				"admin/memory/revoke",
				{ id: target.memory.id },
				cookie,
			);
			expect(revoked.status).toBe(200);
			expect(revoked.body.status).toBe("revoked");
			expect(revoked.body.revokedAt).not.toBeNull();

			await rpc<MemoryRow>(app, "admin/memory/revoke", { id: sibling.memory.id }, cookie);

			const restored = await rpc<MemoryRow>(
				app,
				"admin/memory/update",
				{ id: target.memory.id, status: "active" },
				cookie,
			);
			expect(restored.status).toBe(200);
			expect(restored.body.status).toBe("active");
			expect(restored.body.revokedAt).toBeNull();

			const activeList = await rpc<MemoryRow[]>(
				app,
				"admin/memory/list",
				{ status: "active" },
				cookie,
			);
			expect(activeList.status).toBe(200);
			expect(activeList.body.map((row) => row.id)).toContain(target.memory.id);
			expect(activeList.body.map((row) => row.id)).not.toContain(sibling.memory.id);
			expect((await lifecycle.memory.get(sibling.memory.id))?.status).toBe("revoked");
			expect((await lifecycle.memory.get(sibling.memory.id))?.revokedAt).not.toBeNull();
		} finally {
			await lifecycle.stop();
		}
	});

	test("admin.sessions.send with target='channel' delivers media parts to the channel adapter", async () => {
		const dir = await createTempDir("tsukaima-library-channel-media-");
		const { app, lifecycle } = createApp(adminEnv(dir));
		await lifecycle.start();
		try {
			const cookie = await signIn(app, "operator", "synthetic-library-password");
			const stored = await lifecycle.media.store({
				bytes: new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
				kind: "image",
				mimeType: "image/png",
				origin: { origin: "generated", prompt: "synthetic channel send" },
				source: "generated",
			});

			const receivedParts: (readonly MessagePart[])[] = [];
			const channelId = "synthetic-media-channel";
			lifecycle.channels.register({
				capabilities: () => ["send.text", "send.image"],
				diagnostics: () => ({ connected: true, id: channelId, kind: "fake", state: "connected" }),
				id: channelId,
				kind: "fake",
				onEnvelope: () => undefined,
				resolveRequest: async () => undefined,
				send: async (_target, parts) => {
					receivedParts.push(parts);
					return { platformMessageId: "plat-msg-1" };
				},
				start: async () => undefined,
				stop: async () => undefined,
			});

			const now = new Date().toISOString();
			const chatId = `chat-${randomUUID()}`;
			const sessionId = `sess-${randomUUID()}`;
			await lifecycle.domainDatabase!.insert(chatObjects).values({
				channelId,
				createdAt: now,
				id: chatId,
				kind: "group",
				platformConversationId: "synthetic-group-001",
				status: "active",
				title: "Synthetic Group",
				updatedAt: now,
			});
			await lifecycle.domainDatabase!.insert(conversations).values({
				channelId,
				chatObjectId: chatId,
				createdAt: now,
				durableConversationId: `durable-${sessionId}`,
				id: sessionId,
				kind: "group",
				platformConversationId: "synthetic-group-001",
				status: "active",
				title: "Main",
				updatedAt: now,
			});

			const sent = await rpc<{ deliveryStatus: string }>(
				app,
				"admin/sessions/send",
				{
					parts: [
						{ text: "Synthetic caption", type: "text" },
						{ mediaId: stored.id, mimeType: "image/png", type: "image" },
					],
					sessionId,
					target: "channel",
					text: "Synthetic caption",
				},
				cookie,
			);
			expect(sent.status).toBe(200);
			expect(sent.body.deliveryStatus).toBe("sent");
			expect(receivedParts).toHaveLength(1);
			expect(receivedParts[0]).toEqual([
				{ text: "Synthetic caption", type: "text" },
				{ mediaId: stored.id, mimeType: "image/png", type: "image" },
			]);
		} finally {
			await lifecycle.stop();
		}
	});
});
