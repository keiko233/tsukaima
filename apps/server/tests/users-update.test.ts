import { afterEach, describe, expect, test } from "bun:test";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import type { UserDetail } from "@tsukaima/contracts";
import { auditLog, users } from "@tsukaima/db";
import { createApp } from "../src/app.ts";
import { signIn } from "./test-auth.ts";

const directories: string[] = [];

afterEach(async () => {
	await Promise.all(
		directories.splice(0).map((dir) => fs.rm(dir, { force: true, recursive: true })),
	);
});

async function createFixture() {
	const directory = await fs.mkdtemp(join(tmpdir(), "tsukaima-users-update-"));
	directories.push(directory);
	const { app, auth, lifecycle } = createApp({
		TSUKAIMA_ADMIN_PASSWORD: "synthetic-password",
		TSUKAIMA_ADMIN_USERNAME: "operator",
		TSUKAIMA_DATA_DIR: directory,
		TSUKAIMA_PORT: "7424",
	});
	await lifecycle.start();
	const database = lifecycle.domainDatabase!;
	const now = new Date().toISOString();
	await database.insert(users).values({
		createdAt: now,
		displayName: "Synthetic Person",
		id: "user-1",
		kind: "human",
		notes: null,
		preferredName: null,
		trustLevel: "normal",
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

describe("admin.users.update (GAP-16)", () => {
	test("rejects unauthenticated requests", async () => {
		const fixture = await createFixture();
		try {
			const res = await rpc(fixture.app, "admin/users/update", {
				trustLevel: "trusted",
				userId: "user-1",
			});
			expect(res.status).toBe(401);
		} finally {
			await fixture.cleanup();
		}
	});

	test("rejects invalid trustLevel, empty patch, unknown fields, and unknown user", async () => {
		const fixture = await createFixture();
		try {
			const badTrust = await rpc(
				fixture.app,
				"admin/users/update",
				{ trustLevel: "superadmin", userId: "user-1" },
				fixture.cookie,
			);
			expect(badTrust.status).toBe(400);

			const emptyPatch = await rpc(
				fixture.app,
				"admin/users/update",
				{ userId: "user-1" },
				fixture.cookie,
			);
			expect(emptyPatch.status).toBe(400);

			const extraField = await rpc(
				fixture.app,
				"admin/users/update",
				{ displayName: "Nope", userId: "user-1" },
				fixture.cookie,
			);
			expect(extraField.status).toBe(400);

			const missing = await rpc(
				fixture.app,
				"admin/users/update",
				{ trustLevel: "trusted", userId: "missing-user" },
				fixture.cookie,
			);
			expect(missing.status).toBe(404);
		} finally {
			await fixture.cleanup();
		}
	});

	test("updates trustLevel, preferredName, and notes idempotently and audits old/new trustLevel", async () => {
		const fixture = await createFixture();
		try {
			const updated = await rpc<UserDetail>(
				fixture.app,
				"admin/users/update",
				{
					notes: "  Prefers brief replies.  ",
					preferredName: "  Syn  ",
					trustLevel: "trusted",
					userId: "user-1",
				},
				fixture.cookie,
			);
			expect(updated.status).toBe(200);
			expect(updated.body.trustLevel).toBe("trusted");
			expect(updated.body.preferredName).toBe("Syn");
			expect(updated.body.notes).toBe("Prefers brief replies.");

			// Idempotent repeat does not mutate or fail.
			const again = await rpc<UserDetail>(
				fixture.app,
				"admin/users/update",
				{
					notes: "Prefers brief replies.",
					preferredName: "Syn",
					trustLevel: "trusted",
					userId: "user-1",
				},
				fixture.cookie,
			);
			expect(again.status).toBe(200);
			expect(again.body.trustLevel).toBe("trusted");

			// Empty string / null clears nullable fields.
			const cleared = await rpc<UserDetail>(
				fixture.app,
				"admin/users/update",
				{
					notes: "",
					preferredName: null,
					trustLevel: "restricted",
					userId: "user-1",
				},
				fixture.cookie,
			);
			expect(cleared.status).toBe(200);
			expect(cleared.body.notes).toBeNull();
			expect(cleared.body.preferredName).toBeNull();
			expect(cleared.body.trustLevel).toBe("restricted");

			const auditRows = await fixture.database
				.select()
				.from(auditLog)
				.where(eq(auditLog.action, "user.update"));
			expect(auditRows).toHaveLength(3);
			expect(JSON.parse(auditRows[0]!.payloadJson!)).toEqual({
				changed: true,
				changedFields: ["trustLevel", "preferredName", "notes"],
				trustLevel: { from: "normal", to: "trusted" },
			});
			expect(JSON.parse(auditRows[1]!.payloadJson!)).toEqual({
				changed: false,
				changedFields: [],
				trustLevel: { from: "trusted", to: "trusted" },
			});
			expect(JSON.parse(auditRows[2]!.payloadJson!)).toEqual({
				changed: true,
				changedFields: ["trustLevel", "preferredName", "notes"],
				trustLevel: { from: "trusted", to: "restricted" },
			});
		} finally {
			await fixture.cleanup();
		}
	});
});
