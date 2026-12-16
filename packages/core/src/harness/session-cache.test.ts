import { describe, expect, test } from "bun:test";
import type { HarnessSession } from "@tanstack/ai-harness";
import { ConversationSessionCache } from "./session-cache.ts";

function makeFakeSession(id: string, closedIds: string[]): HarnessSession {
	return {
		close: async () => {
			closedIds.push(id);
		},
		snapshot: () => ({ status: "idle" }),
		threadId: id,
	} as unknown as HarnessSession;
}

describe("ConversationSessionCache", () => {
	test("deduplicates concurrent open() calls for the same thread (single-flight)", async () => {
		let openCalls = 0;
		let releaseOpen: (() => void) | undefined;
		const gate = new Promise<void>((resolve) => {
			releaseOpen = resolve;
		});
		const closedIds: string[] = [];

		const cache = new ConversationSessionCache({
			isActive: () => false,
			maxOpenSessions: 4,
		});

		const openOne = () =>
			cache.open(
				"conv-1",
				async () => {
					openCalls += 1;
					await gate;
					return makeFakeSession(`conv-1#${openCalls}`, closedIds);
				},
				() => false,
			);

		const pending = Promise.all([openOne(), openOne(), openOne()]);
		releaseOpen?.();
		const [a, b, c] = await pending;

		expect(openCalls).toBe(1);
		expect(a).toBe(b);
		expect(b).toBe(c);
		expect(a.threadId).toBe("conv-1#1");
	});

	test("evicts least-recently-used idle sessions while preserving active and subscriber-pinned sessions", async () => {
		const active = new Set<string>(["conv-1"]);
		const closedIds: string[] = [];

		const cache = new ConversationSessionCache({
			isActive: (threadId) => active.has(threadId),
			maxOpenSessions: 2,
		});

		const openId = (id: string) =>
			cache.open(
				id,
				async () => makeFakeSession(id, closedIds),
				() => false,
			);

		await openId("conv-1"); // active (cannot evict)
		await openId("conv-2"); // subscriber-pinned (cannot evict)
		const unpin2 = cache.addSubscriber("conv-2");
		await openId("conv-3"); // idle
		await openId("conv-4"); // idle -> should evict conv-3, keeping conv-1 & conv-2

		expect(closedIds).toEqual(["conv-3"]);
		expect(cache.has("conv-1")).toBe(true);
		expect(cache.has("conv-2")).toBe(true);
		expect(cache.has("conv-3")).toBe(false);
		expect(cache.has("conv-4")).toBe(true);

		// Touch conv-4 via get() so it is newer than conv-2; unpinning conv-2 immediately evicts conv-2
		cache.get("conv-4");
		unpin2();
		expect(closedIds).toEqual(["conv-3", "conv-2"]);
		expect(cache.has("conv-2")).toBe(false);
		expect(cache.has("conv-4")).toBe(true);

		// Opening conv-5 beyond maxOpenSessions=2 evicts idle conv-4 while preserving active conv-1
		await openId("conv-5");
		expect(closedIds).toEqual(["conv-3", "conv-2", "conv-4"]);
		expect(cache.has("conv-1")).toBe(true);
		expect(cache.has("conv-4")).toBe(false);
		expect(cache.has("conv-5")).toBe(true);

		cache.clear();
		expect(cache.size).toBe(0);
	});
});
