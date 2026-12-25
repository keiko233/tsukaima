import { describe, expect, test } from "bun:test";
import {
	FrameDeltaGate,
	computeDHash64FromGray9x8,
	hammingDistance64,
} from "../src/services/realtime/frame-delta-gate.ts";
import {
	LiveDeviceSessionPool,
	computeLivePreambleHash,
	extractSessionResumptionUpdate,
	type LivePreambleDescriptor,
	type ManagedLiveConnection,
} from "../src/services/realtime/live-session-pool.ts";
import {
	buildRealtimeActionChunk,
	selectTypeSlotMethod,
} from "../src/services/realtime/realtime-action-chunk.ts";
import type { FrameFenceEntry } from "../src/services/realtime/frame-fence-ring.ts";

function makeGrayGrid(seed: number, invertHalf = false): Uint8Array {
	const grid = new Uint8Array(72);
	for (let r = 0; r < 8; r += 1) {
		for (let c = 0; c < 9; c += 1) {
			const val = (c * 25 + r * 7 + seed) % 255;
			grid[r * 9 + c] = invertHalf && r >= 4 ? 255 - val : val;
		}
	}
	return grid;
}

describe("FrameDeltaGate", () => {
	test("pushes initial frame, suppresses static screen, and fires on action or ROI delta", () => {
		const gate = new FrameDeltaGate({
			dHashThreshold: 4,
			minIntervalMs: 1_000,
			roiHammingThreshold: 2,
		});
		const baseGrid = makeGrayGrid(10);
		const baseRoi = makeGrayGrid(20);
		const bytes = new Uint8Array([1, 2, 3, 4]);

		const first = gate.evaluate({
			activeAppId: "code",
			capturedAtMs: 1_000,
			focusWindowHash: "win-1",
			frameSeq: 1,
			grayGrid9x8: baseGrid,
			imageBytes: bytes,
			roiGrayGrid9x8: baseRoi,
		});
		expect(first.shouldPush).toBe(true);
		expect(first.reason).toBe("initial");

		const staticFrame = gate.evaluate({
			activeAppId: "code",
			capturedAtMs: 2_500,
			focusWindowHash: "win-1",
			frameSeq: 2,
			grayGrid9x8: baseGrid,
			imageBytes: bytes,
			roiGrayGrid9x8: baseRoi,
		});
		expect(staticFrame.shouldPush).toBe(false);
		expect(staticFrame.hammingDistance).toBe(0);

		const roiChanged = gate.evaluate({
			activeAppId: "code",
			capturedAtMs: 3_600,
			focusWindowHash: "win-1",
			frameSeq: 3,
			grayGrid9x8: baseGrid,
			imageBytes: bytes,
			roiGrayGrid9x8: makeGrayGrid(20, true),
		});
		expect(roiChanged.shouldPush).toBe(true);
		expect(roiChanged.reason).toBe("roi_change");

		gate.markActionDirty();
		const actionTriggered = gate.evaluate({
			activeAppId: "code",
			capturedAtMs: 3_700, // bypasses 1000ms interval on action trigger
			focusWindowHash: "win-1",
			frameSeq: 4,
			grayGrid9x8: baseGrid,
			imageBytes: bytes,
		});
		expect(actionTriggered.shouldPush).toBe(true);
		expect(actionTriggered.reason).toBe("action_triggered");
	});

	test("computes exact 64-bit Hamming distance", () => {
		const a = computeDHash64FromGray9x8(makeGrayGrid(1, false));
		const b = computeDHash64FromGray9x8(makeGrayGrid(1, true));
		expect(hammingDistance64(a, a)).toBe(0);
		expect(hammingDistance64(a, b)).toBeGreaterThan(10);
	});
});

describe("LiveDeviceSessionPool", () => {
	const baseDescriptor: LivePreambleDescriptor = {
		actionReliabilityMode: "deterministic_agent",
		enableVideo: true,
		modelId: "gemini-live-1",
		providerId: "google",
		systemInstruction: "Operate desktop cleanly.",
		tools: [{ name: "device_a11y", parameters: { b: 2, a: 1 } }],
	};

	test("reuses warm session on identical canonical preambleHash and rotates on tool change", async () => {
		let createdCount = 0;
		const closedReasons: string[] = [];
		const pool = new LiveDeviceSessionPool({
			factory: {
				async create(descriptor) {
					createdCount += 1;
					let connected = true;
					return {
						async close(reason) {
							connected = false;
							closedReasons.push(reason);
						},
						get connected() {
							return connected;
						},
						interactionId: `int-${createdCount}`,
						modelId: descriptor.modelId,
						providerId: descriptor.providerId,
					};
				},
			},
		});

		const key = { ownerId: "goal-1", ownerKind: "goal" as const, targetId: "linux:desktop" };
		const controller = new AbortController();

		const lease1 = await pool.acquire({
			descriptor: baseDescriptor,
			key,
			signal: controller.signal,
		});
		expect(lease1.reused).toBe(false);
		expect(lease1.connection.interactionId).toBe("int-1");
		await lease1.release();

		// Same tools with different JSON key order -> same canonical preambleHash -> reused!
		const reorderedDescriptor: LivePreambleDescriptor = {
			...baseDescriptor,
			tools: [{ parameters: { a: 1, b: 2 }, name: "device_a11y" }],
		};
		expect(computeLivePreambleHash(baseDescriptor)).toBe(
			computeLivePreambleHash(reorderedDescriptor),
		);

		const lease2 = await pool.acquire({
			descriptor: reorderedDescriptor,
			key,
			signal: controller.signal,
		});
		expect(lease2.reused).toBe(true);
		expect(lease2.connection.interactionId).toBe("int-1");
		await lease2.release();

		// Changed toolset -> rotates session
		const changedDescriptor: LivePreambleDescriptor = {
			...baseDescriptor,
			tools: [{ name: "device_exec" }],
		};
		const lease3 = await pool.acquire({
			descriptor: changedDescriptor,
			key,
			signal: controller.signal,
		});
		expect(lease3.reused).toBe(false);
		expect(lease3.connection.interactionId).toBe("int-2");
		expect(closedReasons).toContain("rotated");
		await lease3.release();
		await pool.shutdown();
	});

	test("tracks SessionResumptionUpdate and reconnects warm session using handle", async () => {
		const resumedHandles: string[] = [];
		let connected = true;
		const conn: ManagedLiveConnection = {
			async close() {
				connected = false;
			},
			get connected() {
				return connected;
			},
			interactionId: "int-resume",
			modelId: "gemini-live-1",
			providerId: "google",
			async reconnect(handle) {
				if (handle !== undefined) resumedHandles.push(handle);
				connected = true;
			},
		};
		const pool = new LiveDeviceSessionPool({
			factory: {
				async create() {
					return conn;
				},
			},
		});
		const key = { ownerId: "goal-2", ownerKind: "goal" as const, targetId: "linux:desktop" };
		const lease1 = await pool.acquire({
			descriptor: baseDescriptor,
			key,
			signal: new AbortController().signal,
		});
		const parsed = extractSessionResumptionUpdate({
			sessionResumptionUpdate: { newHandle: "resume-tok-42", resumable: true },
		});
		expect(parsed?.handle).toBe("resume-tok-42");
		lease1.recordResumptionUpdate(parsed!.handle, parsed!.resumable);
		await lease1.release();

		// Simulate transient drop
		connected = false;
		const lease2 = await pool.acquire({
			descriptor: baseDescriptor,
			key,
			signal: new AbortController().signal,
		});
		expect(lease2.reused).toBe(true);
		expect(resumedHandles).toEqual(["resume-tok-42"]);
		await lease2.release();
		await pool.shutdown();
	});

	test("enforces per-provider quota cooldown", async () => {
		let nowMs = 10_000;
		const pool = new LiveDeviceSessionPool({
			factory: {
				async create(d) {
					return {
						async close() {},
						connected: true,
						interactionId: "int-q",
						modelId: d.modelId,
						providerId: d.providerId,
					};
				},
			},
			now: () => nowMs,
			quotaCooldownMs: 60_000,
		});
		pool.markQuotaExhausted("google", "gemini-live-1");
		expect(pool.isInQuotaCooldown("google", "gemini-live-1")).toBe(true);
		await expect(
			pool.acquire({
				descriptor: baseDescriptor,
				key: { ownerId: "g", ownerKind: "goal", targetId: null },
				signal: new AbortController().signal,
			}),
		).rejects.toThrow("live_quota_cooldown_active");

		nowMs += 61_000;
		expect(pool.isInQuotaCooldown("google", "gemini-live-1")).toBe(false);
	});
});

describe("realtime-action-chunk atomic clipboard selection", () => {
	test("routes CJK, multi-line, and long text to clipboard while keeping short ASCII on keystroke", () => {
		expect(selectTypeSlotMethod("hello")).toBe("keystroke");
		expect(selectTypeSlotMethod("你好世界")).toBe("clipboard");
		expect(selectTypeSlotMethod("line1\nline2")).toBe("clipboard");
		expect(selectTypeSlotMethod("tab\tindented")).toBe("clipboard");
	});

	test("long CJK payload stays within action chunk duration cap via atomic clipboard", () => {
		const frame: FrameFenceEntry = {
			activeAppId: "com.example.app",
			capturedAtMs: 1_000,
			dualFence: {
				agentBootNonce: "0123456789abcdef",
				devicePreemptSeq: 0,
				runnerRunEpoch: 1,
				topologyVersion: 1,
			},
			focusWindowHash: "0123456789abcdef",
			frameSeq: 1,
			outputFrame: {
				logicalInjectSize: { height: 1080, width: 1920 },
				outputId: "out-1",
				physicalCaptureSize: { height: 1080, width: 1920 },
				scaleMilli: 1_000,
				topologyVersion: 1,
				transformRot: 0,
			},
			resolvedCandidates: [],
		};
		const result = buildRealtimeActionChunk({
			frame,
			steps: [{ action: "type_text", kind: "keyboard", text: "测试长文本输入".repeat(80) }],
		});
		expect(result.ok).toBe(true);
		if (result.ok) {
			const step = result.chunk.steps[0];
			expect(step?.op).toBe("type_slot");
			if (step?.op === "type_slot") {
				expect(step.method).toBe("clipboard");
			}
		}
	});
});
