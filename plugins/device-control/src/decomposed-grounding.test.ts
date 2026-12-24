import { describe, expect, test } from "bun:test";
import {
	CONSENSUS_CONFIDENCE_BOOST,
	adjudicateTileCandidates,
	planDecomposedGroundingTiles,
	projectTilePointToGlobal10k,
} from "./decomposed-grounding.ts";

describe("planDecomposedGroundingTiles", () => {
	test("skips decomposition on compact/mobile displays (maxDim < 1600)", () => {
		const plan = planDecomposedGroundingTiles({ heightPx: 1280, widthPx: 720 });
		expect(plan.decomposed).toBe(false);
		expect(plan.reason).toBe("compact_viewport");
		expect(plan.grid).toEqual({ cols: 1, rows: 1 });
		expect(plan.tiles).toHaveLength(1);
		expect(plan.tiles[0]?.isFullViewport).toBe(true);
		expect(plan.tiles[0]?.norm10kBounds).toEqual([0, 0, 10_000, 10_000]);
	});

	test("decomposes 1080p/1440p into 2x2 overlapping tiles and 4K into 3x2 overlapping tiles", () => {
		const hd = planDecomposedGroundingTiles({ heightPx: 1080, widthPx: 1920 });
		expect(hd.decomposed).toBe(true);
		expect(hd.grid).toEqual({ cols: 2, rows: 2 });
		expect(hd.tiles).toHaveLength(4);
		expect(hd.overlapRatio).toBe(0.15);
		const t0 = hd.tiles[0]!;
		const t1 = hd.tiles[1]!;
		expect(t0.pixelBounds.x + t0.pixelBounds.width).toBeGreaterThan(t1.pixelBounds.x);

		const uhd = planDecomposedGroundingTiles({ heightPx: 2160, widthPx: 3840 });
		expect(uhd.decomposed).toBe(true);
		expect(uhd.grid).toEqual({ cols: 3, rows: 2 });
		expect(uhd.tiles).toHaveLength(6);
	});
});

describe("projectTilePointToGlobal10k", () => {
	test("projects local coordinates accurately into clamped integer global point10k", () => {
		const plan = planDecomposedGroundingTiles({ heightPx: 1080, widthPx: 1920 });
		const bottomRight = plan.tiles.find((t) => t.row === 1 && t.col === 1)!;

		const [gx, gy] = projectTilePointToGlobal10k(bottomRight, { x: 10_000, y: 10_000 });
		expect(gx).toBe(10_000);
		expect(gy).toBe(10_000);

		const [cx, cy] = projectTilePointToGlobal10k(bottomRight, { x: 5_000, y: 5_000 });
		expect(cx).toBeGreaterThan(5_000);
		expect(cy).toBeGreaterThan(5_000);
		expect(Number.isInteger(cx)).toBe(true);
		expect(Number.isInteger(cy)).toBe(true);

		const [clampedX, clampedY] = projectTilePointToGlobal10k(bottomRight, { x: -500, y: 20_000 });
		expect(clampedX).toBe(bottomRight.norm10kBounds[0]);
		expect(clampedY).toBe(bottomRight.norm10kBounds[3]);
	});
});

describe("adjudicateTileCandidates", () => {
	test("merges spatially coincident cross-tile predictions in overlap zone, boosts confidence, and drops NaN coordinates", () => {
		const plan = planDecomposedGroundingTiles({ heightPx: 1080, widthPx: 1920 });
		const left = plan.tiles.find((t) => t.row === 0 && t.col === 0)!;
		const right = plan.tiles.find((t) => t.row === 0 && t.col === 1)!;

		const targetGlobalX = 5_000;
		const targetGlobalY = 2_500;
		const toLocal = (tile: typeof left, gx: number, gy: number) => ({
			x: ((gx - tile.norm10kBounds[0]) / (tile.norm10kBounds[2] - tile.norm10kBounds[0])) * 10_000,
			y: ((gy - tile.norm10kBounds[1]) / (tile.norm10kBounds[3] - tile.norm10kBounds[1])) * 10_000,
		});

		const result = adjudicateTileCandidates([
			{
				confidence: 0.78,
				localPoint10k: toLocal(left, targetGlobalX - 20, targetGlobalY),
				tile: left,
			},
			{
				confidence: 0.74,
				localPoint10k: toLocal(right, targetGlobalX + 20, targetGlobalY),
				tile: right,
			},
			{
				confidence: 0.99,
				localPoint10k: { x: Number.NaN, y: 2_500 },
				tile: right,
			},
			{
				confidence: 0.85,
				localPoint10k: { x: 1_000, y: 1_000 },
				tile: left,
			},
		]);

		expect(result.mode).toBe("concise_direct");
		expect(result.clusters).toHaveLength(2);
		expect(result.winner?.memberCount).toBe(2);
		expect(result.winner?.tileIds).toEqual(["tile-r0c0", "tile-r0c1"]);
		expect(result.winner?.consensusConfidence).toBeCloseTo(0.78 + CONSENSUS_CONFIDENCE_BOOST, 4);
		expect(result.winner?.globalPoint10k[0]).toBeGreaterThan(4_970);
		expect(result.winner?.globalPoint10k[0]).toBeLessThan(5_030);
	});
});
