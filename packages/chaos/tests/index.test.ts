import { describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { MessageEnvelope } from "@tsukaima/contracts";
import {
	AbuseGuard,
	DuplicateEnvelopeIdError,
	EnvelopeValidationError,
	IdempotentIngest,
	InvalidEnvelopeError,
	openChaoticPersistence,
	OversizeMessageError,
	RateLimiter,
	runRestartDrill,
	TransientHarnessPersistence,
} from "../src/index.ts";

const envelope = (id = "envelope-1", text = "hello"): MessageEnvelope => ({
	channelId: "test",
	channelKind: "webui",
	conversationKey: { kind: "webui" },
	id,
	mentions: [],
	parts: [{ text, type: "text" }],
	sender: { displayName: "Tester", id: "user-1", platformId: "user-1" },
	source: { timestampMs: 0 },
});

describe("chaos abuse guard", () => {
	test("accepts a valid envelope and reports size", () => {
		const guard = new AbuseGuard({ maxBytes: 1_024 });
		const result = guard.check(envelope());
		expect(result.actualBytes).toBeGreaterThan(0);
		expect(result.envelope.id).toBe("envelope-1");
	});

	test("rejects oversized and invalid envelopes", () => {
		const guard = new AbuseGuard({ maxBytes: 1 });
		expect(() => guard.check(envelope())).toThrow(OversizeMessageError);
		const invalid = envelope("envelope-2");
		delete (invalid.parts[0] as { text?: string; type: "text" }).text;
		expect(() => new AbuseGuard().check(invalid)).toThrow(EnvelopeValidationError);
		expect(() => new AbuseGuard().check({ invalid: true })).toThrow(InvalidEnvelopeError);
	});
});

describe("chaos rate limit", () => {
	test("allows the window limit then reports retry timing", () => {
		const limiter = new RateLimiter({ intervalMs: 100, limit: 2 });
		expect(limiter.check("sender", 1)).toEqual({ allowed: true, remaining: 1, retryAfterMs: 0 });
		expect(limiter.check("sender", 2)).toEqual({ allowed: true, remaining: 0, retryAfterMs: 0 });
		const blocked = limiter.check("sender", 3);
		expect(blocked.allowed).toBeFalse();
		expect(blocked.retryAfterMs).toBe(98);
		expect(limiter.check("sender", 101)).toEqual({ allowed: true, remaining: 0, retryAfterMs: 0 });
	});

	test("rejects duplicate IDs without consuming another slot", () => {
		const ingest = new IdempotentIngest({
			rateLimiter: new RateLimiter({ intervalMs: 1_000, limit: 2 }),
			sizeLimitBytes: 65_536,
		});
		expect(ingest.ingest({ envelope: envelope("m1"), key: "sender", nowMs: 1 })).toEqual({
			allowed: true,
			remaining: 1,
			retryAfterMs: 0,
		});
		expect(() => ingest.ingest({ envelope: envelope("m1"), key: "sender", nowMs: 2 })).toThrow(
			DuplicateEnvelopeIdError,
		);
		const next = ingest.ingest({ envelope: envelope("m2"), key: "sender", nowMs: 2_000 });
		expect(next.allowed).toBeTrue();
	});
});

describe("chaos transient persistence", () => {
	test("recovers after injected failures on LogStore/MetadataStore and wraps exhaustion", async () => {
		const directory = await mkdtemp(join(tmpdir(), "tsukaima-chaos-"));
		try {
			let setCalls = 0;
			let appendCalls = 0;
			const handle = await openChaoticPersistence(join(directory, "domain.sqlite"), {
				fail: (operation) => {
					if (operation === "set") return ++setCalls < 2;
					if (operation === "append") return ++appendCalls < 2;
					return false;
				},
			});
			try {
				await handle.chaotic.metadata.set("chaos", "key-1", { ok: true });
				expect(await handle.chaotic.metadata.get("chaos", "key-1")).toEqual({ ok: true });
				expect(setCalls).toBe(2);

				await handle.chaotic.log.append({
					epoch: 0,
					logId: "chaos-log-1",
					records: [{ text: "hello", type: "synthetic" }],
					seq: 1,
				});
				const entries = await handle.chaotic.log.read({ logId: "chaos-log-1" });
				expect(entries).toHaveLength(1);
				expect(appendCalls).toBe(2);

				const failing = new TransientHarnessPersistence(handle.chaotic, {
					fail: () => true,
					maxRetries: 2,
				});
				await expect(failing.metadata.get("chaos", "key-1")).rejects.toThrow(
					"Durable operation failed: get",
				);
				await expect(failing.log.read({ logId: "chaos-log-1" })).rejects.toThrow(
					"Durable operation failed: read",
				);
			} finally {
				await handle.close();
			}
		} finally {
			await rm(directory, { force: true, recursive: true });
		}
	});
});

describe("chaos restart drill", () => {
	test("persists committed turns and resumes interrupted turns across SQLite reopen", async () => {
		const directory = await mkdtemp(join(tmpdir(), "tsukaima-restart-"));
		try {
			const result = await runRestartDrill(join(directory, "domain.sqlite"));
			expect(result.committedBeforeRestart).toBeTrue();
			expect(result.observedAfterRestart).toBeTrue();
			expect(result.injectedFailures).toBe(2);
			expect(result.entryCountAfterRestart).toBeGreaterThanOrEqual(2);
			expect(result.logEntriesAfterRestart).toBeGreaterThan(0);
			expect(result.resumedAnswerText).toBe("resumed-after-restart");
		} finally {
			await rm(directory, { force: true, recursive: true });
		}
	});
});
