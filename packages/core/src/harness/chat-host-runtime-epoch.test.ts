import { describe, expect, test } from "bun:test";
import type { HarnessSession } from "@tanstack/ai-harness";
import { memoryPersistence } from "@tanstack/ai-persistence";
import { NS_META, NS_TOOLS } from "./chat-host-helpers.ts";
import {
	RUNTIME_EPOCH_META_PREFIX,
	computeRuntimeCapabilitySnapshot,
	diffCapabilitySnapshots,
	hashToolSignature,
	pruneThreadDiscoveredTools,
	reconcileConversationRuntimeEpoch,
	renderRuntimeUpdateBlock,
} from "./chat-host-runtime-epoch.ts";
import {
	IM_RUNTIME_UPDATE_RECORD_TYPE,
	imModelProjection,
	imRuntimeUpdateRecord,
} from "./im-records.ts";
import type { ThreadToolAccessState } from "./tool-bridge.ts";

function fakeSession(initialMessages: readonly { role: string; content: string }[] = []) {
	const appended: Array<{ inputId: string; records: readonly unknown[] }> = [];
	const session = {
		appendRecords: async (input: { inputId: string; records: readonly unknown[] }) => {
			appended.push(input);
			return { status: "accepted" as const };
		},
		transcript: async () => [...initialMessages],
	} as unknown as HarnessSession;
	return { appended, session };
}

describe("chat-host-runtime-epoch", () => {
	test("computes identical fingerprints regardless of key order", () => {
		const snapA = computeRuntimeCapabilitySnapshot({
			appVersion: "0.60.1",
			capabilityFlags: { deviceControl: true, goalSurface: true },
			harnessRuleVersion: "2026-12-17.1",
			skillDigests: { b: "2", a: "1" },
			toolDigests: { device_observe: "aaa", goal_start: "bbb" },
		});
		const snapB = computeRuntimeCapabilitySnapshot({
			appVersion: "0.60.1",
			capabilityFlags: { goalSurface: true, deviceControl: true },
			harnessRuleVersion: "2026-12-17.1",
			skillDigests: { a: "1", b: "2" },
			toolDigests: { goal_start: "bbb", device_observe: "aaa" },
		});
		expect(snapA.fingerprint).toBe(snapB.fingerprint);
		expect(snapA.fingerprint).toHaveLength(16);
	});

	test("hashes tool descriptions and parameter schemas deterministically", () => {
		const h1 = hashToolSignature({
			description: "Observe device",
			name: "device_observe",
			parameters: { properties: { b: { type: "string" }, a: { type: "number" } }, type: "object" },
		});
		const h2 = hashToolSignature({
			description: "Observe device",
			name: "device_observe",
			parameters: { type: "object", properties: { a: { type: "number" }, b: { type: "string" } } },
		});
		const h3 = hashToolSignature({
			description: "Observe device (use goal_start for loops)",
			name: "device_observe",
			parameters: { type: "object", properties: { a: { type: "number" }, b: { type: "string" } } },
		});
		expect(h1).toBe(h2);
		expect(h1).not.toBe(h3);
	});

	test("silently baselines a brand-new conversation without emitting <runtime-update>", async () => {
		const metadata = memoryPersistence().stores.metadata;
		const { appended, session } = fakeSession([]);
		const current = computeRuntimeCapabilitySnapshot({
			appVersion: "0.60.1",
			toolDigests: { device_observe: "v1" },
		});
		const res = await reconcileConversationRuntimeEpoch({
			conversationId: "conv-new",
			current,
			invalidateDiscoveredTools: async () => {},
			metadata,
			session,
		});
		expect(res.changed).toBe(false);
		expect(appended).toHaveLength(0);
		expect(await metadata.get(NS_META, `${RUNTIME_EPOCH_META_PREFIX}conv-new`)).toEqual(current);
	});

	test("emits one-time <runtime-update> and invalidates stale discovered tools on upgrade", async () => {
		const metadata = memoryPersistence().stores.metadata;
		const discoveredToolsByThread = new Map<string, Set<string>>([
			["conv-1", new Set(["device_observe", "device_old", "mem_read"])],
		]);
		const toolAccessCache = new Map<string, ThreadToolAccessState>();
		await metadata.set(NS_TOOLS, "conv-1", {
			discovered: ["device_observe", "device_old", "mem_read"],
		} satisfies ThreadToolAccessState);

		const v1 = computeRuntimeCapabilitySnapshot({
			appVersion: "0.60.0",
			capabilityFlags: { deviceControl: true, goalSurface: false },
			harnessRuleVersion: "2026-12-01.1",
			skillDigests: { arknights: "s1" },
			toolDigests: { device_observe: "old-hash", device_old: "x", mem_read: "same" },
		});
		const v2 = computeRuntimeCapabilitySnapshot({
			appVersion: "0.60.1",
			capabilityFlags: { deviceControl: true, goalSurface: true },
			harnessRuleVersion: "2026-12-17.1",
			skillDigests: { arknights: "s2", game_loop: "g1" },
			toolDigests: { device_observe: "new-hash", goal_start: "g", mem_read: "same" },
		});

		await metadata.set(NS_META, `${RUNTIME_EPOCH_META_PREFIX}conv-1`, v1);
		const { appended, session } = fakeSession([{ content: "hi", role: "user" }]);

		const first = await reconcileConversationRuntimeEpoch({
			conversationId: "conv-1",
			current: v2,
			invalidateDiscoveredTools: (conversationId, names) =>
				pruneThreadDiscoveredTools({
					conversationId,
					discoveredToolsByThread,
					metadata,
					names,
					toolAccessCache,
				}),
			metadata,
			session,
		});

		expect(first.changed).toBe(true);
		expect(first.invalidatedTools).toEqual(["device_old", "device_observe"]);
		expect(appended).toHaveLength(1);
		const record = appended[0]?.records[0] as {
			readonly message: { readonly content: string; readonly role: string };
			readonly type: string;
		};
		expect(record.type).toBe(IM_RUNTIME_UPDATE_RECORD_TYPE);
		expect(record.message.role).toBe("user");
		expect(record.message.content).toContain('<runtime-update from="0.60.0" to="0.60.1"');
		expect(record.message.content).toContain("device_observe");
		expect(record.message.content).toContain("goal_start");
		expect(record.message.content).toContain("arknights");
		expect(record.message.content).toContain("goalSurface: false -> true");

		// Stale discovered tools removed; unchanged tool preserved
		expect([...(discoveredToolsByThread.get("conv-1") ?? [])]).toEqual(["mem_read"]);
		const storedAccess = (await metadata.get(NS_TOOLS, "conv-1")) as ThreadToolAccessState;
		expect(storedAccess.discovered).toEqual(["mem_read"]);

		// Second turn with same snapshot is a no-op (KV prefix cache preserved)
		const second = await reconcileConversationRuntimeEpoch({
			conversationId: "conv-1",
			current: v2,
			invalidateDiscoveredTools: async () => {},
			metadata,
			session,
		});
		expect(second.changed).toBe(false);
		expect(appended).toHaveLength(1);
	});

	test("notifies legacy sessions that already have transcript history on first tracked turn", async () => {
		const metadata = memoryPersistence().stores.metadata;
		const { appended, session } = fakeSession([
			{ content: "之前玩游戏卡住了", role: "user" },
			{ content: "好的", role: "assistant" },
		]);
		const current = computeRuntimeCapabilitySnapshot({
			appVersion: "0.60.1",
			toolDigests: { device_observe: "v2", goal_start: "v1" },
		});
		const res = await reconcileConversationRuntimeEpoch({
			conversationId: "conv-legacy",
			current,
			invalidateDiscoveredTools: async () => {},
			metadata,
			session,
		});
		expect(res.changed).toBe(true);
		expect(appended).toHaveLength(1);
		const record = appended[0]?.records[0] as {
			readonly message: { readonly content: string };
		};
		expect(record.message.content).toContain('from="legacy" to="0.60.1"');
	});

	test("imModelProjection projects imRuntimeUpdateRecord once and deduplicates by id", () => {
		const delta = diffCapabilitySnapshots(
			computeRuntimeCapabilitySnapshot({ appVersion: "0.60.0" }),
			computeRuntimeCapabilitySnapshot({ appVersion: "0.60.1" }),
		);
		const record = imRuntimeUpdateRecord({
			content: renderRuntimeUpdateBlock(delta),
			id: `runtime-update-${delta.toFingerprint}`,
			role: "user",
		});
		const projected = imModelProjection.record({ messages: [], record });
		expect(projected).toHaveLength(1);
		expect(projected?.[0]?.id).toBe(`runtime-update-${delta.toFingerprint}`);

		const duplicate = imModelProjection.record({ messages: projected ?? [], record });
		expect(duplicate).toBeUndefined();
	});
});
