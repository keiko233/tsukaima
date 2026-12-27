import { afterEach, describe, expect, test } from "bun:test";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { authAccount } from "@tsukaima/db";
import { hashPassword } from "better-auth/crypto";
import { createApp } from "../src/app.ts";
import {
	resolveAuthPasswordHasher,
	TEST_FAST_KDF_PREFIX,
} from "../src/services/auth-password-hasher.ts";
import { signIn } from "./test-auth.ts";

const STARTUP_LIMIT_MS = 250;

const directories: string[] = [];

afterEach(async () => {
	await Promise.all(
		directories.splice(0).map((directory) => fs.rm(directory, { force: true, recursive: true })),
	);
});

describe("AuthService startup readiness & test KDF policy", () => {
	test("keeps production/dev KDF untouched and allows TSUKAIMA_TEST_FAST_KDF=0 opt-out", async () => {
		expect(resolveAuthPasswordHasher({ NODE_ENV: "production" })).toBeUndefined();
		expect(resolveAuthPasswordHasher({ NODE_ENV: "development" })).toBeUndefined();
		expect(
			resolveAuthPasswordHasher({ NODE_ENV: "test", TSUKAIMA_TEST_FAST_KDF: "0" }),
		).toBeUndefined();

		const testHasher = resolveAuthPasswordHasher({ NODE_ENV: "test" });
		expect(testHasher).toBeDefined();
		const candidate = "ephemeral-unit-test-secret";
		const fastHash = await testHasher!.hash(candidate);
		expect(fastHash.startsWith(TEST_FAST_KDF_PREFIX)).toBe(true);
		expect(await testHasher!.verify({ hash: fastHash, password: candidate })).toBe(true);
		expect(await testHasher!.verify({ hash: fastHash, password: "wrong-candidate" })).toBe(false);

		const nativeHash = await hashPassword(candidate);
		expect(nativeHash.startsWith(TEST_FAST_KDF_PREFIX)).toBe(false);
		expect(await testHasher!.verify({ hash: nativeHash, password: candidate })).toBe(true);
		expect(await testHasher!.verify({ hash: nativeHash, password: "wrong-candidate" })).toBe(false);
	});

	test("initializes admin bootstrap via lifecycle.setBeforeReady without 250ms polling stall", async () => {
		const candidate = "ephemeral-bootstrap-secret";

		const measureStartup = async (): Promise<number> => {
			const directory = await fs.mkdtemp(join(tmpdir(), "tsukaima-auth-perf-"));
			directories.push(directory);
			const startedAt = performance.now();
			const { app, lifecycle } = createApp(
				{
					NODE_ENV: "test",
					TSUKAIMA_ADMIN_PASSWORD: candidate,
					TSUKAIMA_ADMIN_USERNAME: "tsukaima",
					TSUKAIMA_DATA_DIR: directory,
					TSUKAIMA_PORT: "7420",
				},
				{ plugins: [] },
			);
			try {
				await lifecycle.start();
				const elapsedMs = performance.now() - startedAt;

				const cookie = await signIn(app, "tsukaima", candidate);
				expect(cookie).toContain("tsukaima.session_token=");

				const [account] = lifecycle
					.domainDatabase!.select({ credentialHash: authAccount.password })
					.from(authAccount)
					.limit(1)
					.all();
				expect(account?.credentialHash?.startsWith(TEST_FAST_KDF_PREFIX)).toBe(true);
				return elapsedMs;
			} finally {
				await lifecycle.stop();
			}
		};

		// A polling stall adds 250ms to every start, while a busy machine only slows some of them,
		// so the fastest of a few starts tells the two apart.
		let fastestMs = await measureStartup();
		for (let retry = 0; retry < 3 && fastestMs >= STARTUP_LIMIT_MS; retry += 1) {
			fastestMs = Math.min(fastestMs, await measureStartup());
		}
		expect(fastestMs).toBeLessThan(STARTUP_LIMIT_MS);
	});
});
