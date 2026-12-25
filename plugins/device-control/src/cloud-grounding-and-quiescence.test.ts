import { describe, expect, test } from "bun:test";
import { computeCoarseRoiZoomPlan, normalizeGeminiCuCoord } from "./decomposed-grounding.ts";
import {
	resolveCloudPrecisionGrounding,
	type FullResFrameInput,
} from "./cloud-precision-grounding.ts";
import { DEFAULT_GROUNDING_ORDER } from "./fast-path-grounding.ts";
import { computeUiTreeDiff, waitForUiQuiescence } from "./ui-quiescence.ts";
import type { DeviceUiNode } from "@tsukaima/contracts";

const SAMPLE_FRAME: FullResFrameInput = {
	base64Data: "AAAA",
	heightPx: 1440,
	mimeType: "image/jpeg",
	widthPx: 2560,
};

describe("Cloud precision grounding & ROI zoom", () => {
	test("normalizeGeminiCuCoord maps [0, 999] accurately and rejects invalid inputs", () => {
		expect(normalizeGeminiCuCoord(0)).toEqual({ norm10k: 0, norm1k: 0 });
		expect(normalizeGeminiCuCoord(999)).toEqual({ norm10k: 10_000, norm1k: 1_000 });
		expect(normalizeGeminiCuCoord(500)?.norm1k).toBeCloseTo(500.5, 0);
		expect(normalizeGeminiCuCoord(Number.NaN)).toBeUndefined();
		expect(normalizeGeminiCuCoord(-5)).toBeUndefined();
	});

	test("Gemini Computer Use path enforces fail-closed require_confirmation safety_decision", async () => {
		const outcome = await resolveCloudPrecisionGrounding({
			frame: SAMPLE_FRAME,
			ports: {
				geminiComputerUse: async () => ({
					confidence: 0.95,
					safetyDecision: "require_confirmation",
					x999: 499.5,
					y999: 750,
				}),
			},
			targetDescription: "Permanent Delete button",
		});
		expect(outcome.ok).toBe(false);
		expect(outcome.error).toBe("confirmation_required");
		expect(outcome.safetyDecision).toBe("require_confirmation");
		expect(outcome.provider).toBe("gemini_computer_use");
	});

	test("Generic VLM fallback performs 2-stage coarse-to-fine ROI zoom projection", async () => {
		const calls: boolean[] = [];
		const outcome = await resolveCloudPrecisionGrounding({
			frame: SAMPLE_FRAME,
			ports: {
				cropFrame: async (frame, crop) => ({
					...frame,
					heightPx: crop.height,
					widthPx: crop.width,
				}),
				genericVlmLocalize: async ({ isZoomedCrop }) => {
					calls.push(isZoomedCrop);
					// Stage 1 coarse guess at center-right (800, 200); Stage 2 fine guess at crop center (500, 500)
					return isZoomedCrop
						? { confidence: 0.88, x1k: 500, y1k: 500 }
						: { confidence: 0.72, x1k: 800, y1k: 200 };
				},
			},
			targetDescription: "Small toolbar sync icon",
		});
		expect(calls).toEqual([false, true]);
		expect(outcome.ok).toBe(true);
		expect(outcome.provider).toBe("vlm_roi_zoom");
		expect(outcome.point1k?.x).toBeGreaterThanOrEqual(780);
		expect(outcome.point1k?.x).toBeLessThanOrEqual(820);
		expect(outcome.roiUsed).toBeDefined();
	});

	test("computeCoarseRoiZoomPlan clamps near viewport edges", () => {
		const tile = computeCoarseRoiZoomPlan({ heightPx: 1080, widthPx: 1920 }, { x: 10, y: 15 });
		expect(tile.norm10kBounds[0]).toBe(0);
		expect(tile.norm10kBounds[1]).toBe(0);
		expect(tile.pixelBounds.width).toBeGreaterThan(200);
	});

	test("DEFAULT_GROUNDING_ORDER no longer includes grid_15x10", () => {
		expect(DEFAULT_GROUNDING_ORDER).not.toContain("grid_15x10");
	});
});

describe("Adaptive UI quiescence & incremental A11y diff", () => {
	test("waitForUiQuiescence returns immediately after 2 consecutive stable samples", async () => {
		const hashes = ["f1", "f2", "f2", "f2"];
		let idx = 0;
		let nowMs = 0;
		const outcome = await waitForUiQuiescence({
			config: { maxWaitMs: 2_500, pollIntervalMs: 80, requiredStableSamples: 2 },
			now: () => nowMs,
			sample: async () => ({
				a11yHash: idx >= 1 ? "a2" : "a1",
				frameHash: hashes[Math.min(idx++, hashes.length - 1)],
			}),
			sleep: async (ms) => {
				nowMs += ms;
				return true;
			},
		});
		expect(outcome.settled).toBe(true);
		expect(outcome.reason).toBe("stable");
		expect(outcome.polls).toBe(4);
		expect(outcome.elapsedMs).toBe(240);
	});

	test("computeUiTreeDiff emits bounded added, changed, removed, and unchanged counts", () => {
		const pre: DeviceUiNode[] = [
			{
				bounds: { height: 40, width: 100, x: 10, y: 10 },
				interactive: true,
				label: "Save",
				ref: "#1",
				resourceId: "btn-save",
				role: "button",
			},
			{
				bounds: { height: 40, width: 100, x: 10, y: 60 },
				checked: false,
				interactive: true,
				label: "Dark Mode",
				ref: "#2",
				resourceId: "chk-dark",
				role: "checkbox",
			},
		];
		const post: DeviceUiNode[] = [
			pre[0]!,
			{ ...pre[1]!, checked: true },
			{
				bounds: { height: 40, width: 200, x: 10, y: 120 },
				interactive: false,
				label: "Saved!",
				ref: "#3",
				resourceId: "toast-ok",
				role: "text",
			},
		];
		const diff = computeUiTreeDiff(pre, post);
		expect(diff.unchangedCount).toBe(1);
		expect(diff.changed).toHaveLength(1);
		expect(diff.added).toHaveLength(1);
		expect(diff.removed).toHaveLength(0);
	});
});
