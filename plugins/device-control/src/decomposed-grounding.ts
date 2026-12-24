import type { NormRect10k } from "@tsukaima/contracts";

export const DEFAULT_DECOMPOSITION_MIN_MAX_DIM = 1_600;
export const DEFAULT_TILE_OVERLAP_RATIO = 0.15;
export const DEFAULT_MERGE_DISTANCE_10K = 180;
export const CONSENSUS_CONFIDENCE_BOOST = 0.12;

export interface ViewportSizePx {
	readonly heightPx: number;
	readonly widthPx: number;
}

export interface PixelCropBounds {
	readonly height: number;
	readonly width: number;
	readonly x: number;
	readonly y: number;
}

export interface GroundingTile {
	readonly col: number;
	readonly id: string;
	readonly isFullViewport: boolean;
	readonly norm10kBounds: NormRect10k;
	readonly pixelBounds: PixelCropBounds;
	readonly row: number;
}

export interface DecomposedGroundingPlan {
	readonly decomposed: boolean;
	readonly grid: { readonly cols: number; readonly rows: number };
	readonly overlapRatio: number;
	readonly reason: "compact_viewport" | "high_res_decomposed";
	readonly tiles: readonly GroundingTile[];
}

export interface TilePlanOptions {
	readonly cols?: number | undefined;
	readonly minMaxDimForDecomposition?: number | undefined;
	readonly overlapRatio?: number | undefined;
	readonly rows?: number | undefined;
}

export interface TilePoint10k {
	readonly x: number;
	readonly y: number;
}

export interface TileGroundingCandidate {
	readonly confidence: number;
	readonly label?: string | undefined;
	readonly localPoint10k: TilePoint10k;
	readonly tile: GroundingTile;
}

export interface GlobalGroundingCluster {
	readonly consensusConfidence: number;
	readonly globalPoint10k: readonly [number, number];
	readonly memberCount: number;
	readonly tileIds: readonly string[];
}

export interface TileAdjudicationResult {
	readonly clusters: readonly GlobalGroundingCluster[];
	readonly mode: "concise_direct";
	readonly winner: GlobalGroundingCluster | undefined;
}

const clamp = (value: number, min: number, max: number): number =>
	Math.min(max, Math.max(min, value));

const finiteOr = (value: number | undefined, fallback: number): number =>
	value !== undefined && Number.isFinite(value) ? value : fallback;

function computeAxisSpans(
	lengthPx: number,
	segments: number,
	overlapRatio: number,
): Array<{ readonly end: number; readonly start: number }> {
	const baseSpan = lengthPx / segments;
	const pad = baseSpan * overlapRatio * 0.5;
	const spans: Array<{ readonly end: number; readonly start: number }> = [];
	for (let i = 0; i < segments; i += 1) {
		const rawStart = i === 0 ? 0 : Math.floor(i * baseSpan - pad);
		const rawEnd = i === segments - 1 ? lengthPx : Math.ceil((i + 1) * baseSpan + pad);
		const start = clamp(rawStart, 0, Math.max(0, lengthPx - 1));
		const end = clamp(rawEnd, start + 1, lengthPx);
		spans.push({ end, start });
	}
	return spans;
}

/**
 * Plans overlapping sub-image grounding tiles following UI-AGILE.
 * Compact/mobile displays (`maxDim < 1600`) skip decomposition to preserve latency;
 * high-resolution displays partition into `2x2` (>= 1600px) or `3x2` (>= 3200px)
 * overlapping tiles with default 15% overlap.
 */
export function planDecomposedGroundingTiles(
	viewport: ViewportSizePx,
	options: TilePlanOptions = {},
): DecomposedGroundingPlan {
	const widthPx = Math.max(1, Math.round(finiteOr(viewport.widthPx, 1)));
	const heightPx = Math.max(1, Math.round(finiteOr(viewport.heightPx, 1)));
	const minMaxDim = Math.max(
		1,
		Math.round(finiteOr(options.minMaxDimForDecomposition, DEFAULT_DECOMPOSITION_MIN_MAX_DIM)),
	);
	const maxDim = Math.max(widthPx, heightPx);

	if (maxDim < minMaxDim) {
		return {
			decomposed: false,
			grid: { cols: 1, rows: 1 },
			overlapRatio: 0,
			reason: "compact_viewport",
			tiles: [
				{
					col: 0,
					id: "tile-r0c0",
					isFullViewport: true,
					norm10kBounds: [0, 0, 10_000, 10_000],
					pixelBounds: { height: heightPx, width: widthPx, x: 0, y: 0 },
					row: 0,
				},
			],
		};
	}

	const defaultCols = maxDim >= 3_200 ? 3 : 2;
	const cols = clamp(Math.trunc(finiteOr(options.cols, defaultCols)), 1, 6);
	const rows = clamp(Math.trunc(finiteOr(options.rows, 2)), 1, 6);
	const overlapRatio = clamp(finiteOr(options.overlapRatio, DEFAULT_TILE_OVERLAP_RATIO), 0, 0.4);

	const xSpans = computeAxisSpans(widthPx, cols, overlapRatio);
	const ySpans = computeAxisSpans(heightPx, rows, overlapRatio);
	const tiles: GroundingTile[] = [];

	for (let row = 0; row < rows; row += 1) {
		const ySpan = ySpans[row]!;
		const ny0 = clamp(Math.round((ySpan.start / heightPx) * 10_000), 0, 10_000);
		const ny1 = clamp(Math.round((ySpan.end / heightPx) * 10_000), ny0, 10_000);
		for (let col = 0; col < cols; col += 1) {
			const xSpan = xSpans[col]!;
			const nx0 = clamp(Math.round((xSpan.start / widthPx) * 10_000), 0, 10_000);
			const nx1 = clamp(Math.round((xSpan.end / widthPx) * 10_000), nx0, 10_000);
			tiles.push({
				col,
				id: `tile-r${row}c${col}`,
				isFullViewport: false,
				norm10kBounds: [nx0, ny0, nx1, ny1],
				pixelBounds: {
					height: ySpan.end - ySpan.start,
					width: xSpan.end - xSpan.start,
					x: xSpan.start,
					y: ySpan.start,
				},
				row,
			});
		}
	}

	return {
		decomposed: true,
		grid: { cols, rows },
		overlapRatio,
		reason: "high_res_decomposed",
		tiles,
	};
}

/**
 * Projects a tile-local coordinate in `[0..10000]` back into global viewport
 * `point10k` `[0..10000]`, clamped and integer-rounded.
 */
export function projectTilePointToGlobal10k(
	tile: GroundingTile,
	localPoint10k: TilePoint10k,
): readonly [number, number] {
	const [x0, y0, x1, y1] = tile.norm10kBounds;
	const lx = clamp(finiteOr(localPoint10k.x, 5_000), 0, 10_000) / 10_000;
	const ly = clamp(finiteOr(localPoint10k.y, 5_000), 0, 10_000) / 10_000;
	const gx = clamp(Math.round(x0 + lx * (x1 - x0)), 0, 10_000);
	const gy = clamp(Math.round(y0 + ly * (y1 - y0)), 0, 10_000);
	return [gx, gy];
}

interface MutableCluster {
	maxConfidence: number;
	points: Array<{
		readonly confidence: number;
		readonly tileId: string;
		readonly x: number;
		readonly y: number;
	}>;
	tileIds: Set<string>;
}

/**
 * Adjudicates cross-tile grounding predictions in global `point10k` space.
 * Spatially coincident candidates predicted by multiple overlapping tiles are merged
 * into a weighted centroid cluster with a consensus confidence boost. Non-finite coordinates
 * are ignored so NaN/Infinity predictions cannot corrupt cluster centroids.
 */
export function adjudicateTileCandidates(
	candidates: readonly TileGroundingCandidate[],
	options: {
		readonly consensusBoost?: number | undefined;
		readonly mergeDistance10k?: number | undefined;
	} = {},
): TileAdjudicationResult {
	if (candidates.length === 0) {
		return { clusters: [], mode: "concise_direct", winner: undefined };
	}
	const mergeDistance = Math.max(0, finiteOr(options.mergeDistance10k, DEFAULT_MERGE_DISTANCE_10K));
	const consensusBoost = Math.max(0, finiteOr(options.consensusBoost, CONSENSUS_CONFIDENCE_BOOST));
	const clusters: MutableCluster[] = [];

	for (const candidate of candidates) {
		if (
			!Number.isFinite(candidate.localPoint10k.x) ||
			!Number.isFinite(candidate.localPoint10k.y)
		) {
			continue;
		}
		const [gx, gy] = projectTilePointToGlobal10k(candidate.tile, candidate.localPoint10k);
		const confidence = clamp(finiteOr(candidate.confidence, 0), 0, 1);
		let bestCluster: MutableCluster | undefined;
		let bestDist = Number.POSITIVE_INFINITY;

		for (const cluster of clusters) {
			let sumX = 0;
			let sumY = 0;
			for (const p of cluster.points) {
				sumX += p.x;
				sumY += p.y;
			}
			const cx = sumX / cluster.points.length;
			const cy = sumY / cluster.points.length;
			const dist = Math.hypot(gx - cx, gy - cy);
			if (dist <= mergeDistance && dist < bestDist) {
				bestDist = dist;
				bestCluster = cluster;
			}
		}

		if (bestCluster !== undefined) {
			bestCluster.points.push({ confidence, tileId: candidate.tile.id, x: gx, y: gy });
			bestCluster.tileIds.add(candidate.tile.id);
			bestCluster.maxConfidence = Math.max(bestCluster.maxConfidence, confidence);
		} else {
			clusters.push({
				maxConfidence: confidence,
				points: [{ confidence, tileId: candidate.tile.id, x: gx, y: gy }],
				tileIds: new Set([candidate.tile.id]),
			});
		}
	}

	const finalized: GlobalGroundingCluster[] = clusters
		.map((cluster) => {
			let weightSum = 0;
			let wx = 0;
			let wy = 0;
			for (const p of cluster.points) {
				const w = Math.max(0.01, p.confidence);
				weightSum += w;
				wx += p.x * w;
				wy += p.y * w;
			}
			const distinctTiles = cluster.tileIds.size;
			const boosted = clamp(
				cluster.maxConfidence + Math.max(0, distinctTiles - 1) * consensusBoost,
				0,
				1,
			);
			return {
				consensusConfidence: Number(boosted.toFixed(4)),
				globalPoint10k: [
					clamp(Math.round(wx / weightSum), 0, 10_000),
					clamp(Math.round(wy / weightSum), 0, 10_000),
				] as const,
				memberCount: cluster.points.length,
				tileIds: [...cluster.tileIds].toSorted(),
			};
		})
		.toSorted((a, b) => {
			if (b.consensusConfidence !== a.consensusConfidence) {
				return b.consensusConfidence - a.consensusConfidence;
			}
			return b.memberCount - a.memberCount;
		});

	return {
		clusters: finalized,
		mode: "concise_direct",
		winner: finalized[0],
	};
}
