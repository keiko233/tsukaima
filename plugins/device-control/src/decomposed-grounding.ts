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
	count: number;
	maxConfidence: number;
	sumX: number;
	sumY: number;
	tileIds: Set<string>;
	weightSum: number;
	wx: number;
	wy: number;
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
	const mergeDistanceSq = mergeDistance * mergeDistance;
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
		const w = Math.max(0.01, confidence);
		let bestCluster: MutableCluster | undefined;
		let bestDistSq = Number.POSITIVE_INFINITY;

		for (const cluster of clusters) {
			const invCount = 1 / cluster.count;
			const dx = gx - cluster.sumX * invCount;
			const dy = gy - cluster.sumY * invCount;
			const distSq = dx * dx + dy * dy;
			if (distSq <= mergeDistanceSq && distSq < bestDistSq) {
				bestDistSq = distSq;
				bestCluster = cluster;
			}
		}

		if (bestCluster !== undefined) {
			bestCluster.count += 1;
			bestCluster.sumX += gx;
			bestCluster.sumY += gy;
			bestCluster.weightSum += w;
			bestCluster.wx += gx * w;
			bestCluster.wy += gy * w;
			bestCluster.tileIds.add(candidate.tile.id);
			if (confidence > bestCluster.maxConfidence) {
				bestCluster.maxConfidence = confidence;
			}
		} else {
			clusters.push({
				count: 1,
				maxConfidence: confidence,
				sumX: gx,
				sumY: gy,
				tileIds: new Set([candidate.tile.id]),
				weightSum: w,
				wx: gx * w,
				wy: gy * w,
			});
		}
	}

	const finalized: GlobalGroundingCluster[] = clusters
		.map((cluster) => {
			const distinctTiles = cluster.tileIds.size;
			const boosted = clamp(
				cluster.maxConfidence + Math.max(0, distinctTiles - 1) * consensusBoost,
				0,
				1,
			);
			return {
				consensusConfidence: Number(boosted.toFixed(4)),
				globalPoint10k: [
					clamp(Math.round(cluster.wx / cluster.weightSum), 0, 10_000),
					clamp(Math.round(cluster.wy / cluster.weightSum), 0, 10_000),
				] as const,
				memberCount: cluster.count,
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

export const DEFAULT_COARSE_ROI_PADDING = 0.25;
export const DEFAULT_COARSE_HINT_RADIUS_10K = 1_400;
export const DEFAULT_MIN_ROI_SPAN_10K = 1_800;

/**
 * Maps a Gemini Computer Use [0, 999] normalized coordinate into [0, 1000] and [0, 10000].
 */
export function normalizeGeminiCuCoord(
	value999: number,
): { readonly norm10k: number; readonly norm1k: number } | undefined {
	if (!Number.isFinite(value999) || value999 < 0 || value999 > 999.5) return undefined;
	const clamped = clamp(value999, 0, 999);
	const ratio = clamped / 999;
	return {
		norm10k: clamp(Math.round(ratio * 10_000), 0, 10_000),
		norm1k: Math.round(ratio * 10_000) / 10,
	};
}

/**
 * Builds a single high-resolution zoomed GroundingTile centered around a coarse [0, 1000]
 * point or bounding box hint (DiMo-GUI / ScreenSeekeR Stage-2 crop).
 */
export function computeCoarseRoiZoomPlan(
	viewport: ViewportSizePx,
	coarseHint:
		| { readonly height: number; readonly width: number; readonly x: number; readonly y: number }
		| { readonly x: number; readonly y: number },
	options: {
		readonly minSpan10k?: number | undefined;
		readonly paddingRatio?: number | undefined;
	} = {},
): GroundingTile {
	const widthPx = Math.max(1, Math.round(finiteOr(viewport.widthPx, 1)));
	const heightPx = Math.max(1, Math.round(finiteOr(viewport.heightPx, 1)));
	const paddingRatio = clamp(finiteOr(options.paddingRatio, DEFAULT_COARSE_ROI_PADDING), 0, 1);
	const minSpan10k = clamp(
		Math.round(finiteOr(options.minSpan10k, DEFAULT_MIN_ROI_SPAN_10K)),
		400,
		10_000,
	);

	let x0: number;
	let y0: number;
	let x1: number;
	let y1: number;

	if ("width" in coarseHint && "height" in coarseHint) {
		const bx = clamp(finiteOr(coarseHint.x, 500) * 10, 0, 10_000);
		const by = clamp(finiteOr(coarseHint.y, 500) * 10, 0, 10_000);
		const bw = Math.max(minSpan10k, finiteOr(coarseHint.width, 200) * 10);
		const bh = Math.max(minSpan10k, finiteOr(coarseHint.height, 200) * 10);
		const padX = bw * paddingRatio;
		const padY = bh * paddingRatio;
		x0 = clamp(Math.round(bx - padX), 0, 10_000);
		y0 = clamp(Math.round(by - padY), 0, 10_000);
		x1 = clamp(Math.round(bx + bw + padX), x0 + 1, 10_000);
		y1 = clamp(Math.round(by + bh + padY), y0 + 1, 10_000);
	} else {
		const cx = clamp(finiteOr(coarseHint.x, 500) * 10, 0, 10_000);
		const cy = clamp(finiteOr(coarseHint.y, 500) * 10, 0, 10_000);
		const half = Math.max(DEFAULT_COARSE_HINT_RADIUS_10K, Math.round(minSpan10k / 2));
		x0 = clamp(Math.round(cx - half), 0, 10_000);
		y0 = clamp(Math.round(cy - half), 0, 10_000);
		x1 = clamp(Math.round(cx + half), x0 + 1, 10_000);
		y1 = clamp(Math.round(cy + half), y0 + 1, 10_000);
	}

	const px0 = clamp(Math.floor((x0 / 10_000) * widthPx), 0, Math.max(0, widthPx - 1));
	const py0 = clamp(Math.floor((y0 / 10_000) * heightPx), 0, Math.max(0, heightPx - 1));
	const px1 = clamp(Math.ceil((x1 / 10_000) * widthPx), px0 + 1, widthPx);
	const py1 = clamp(Math.ceil((y1 / 10_000) * heightPx), py0 + 1, heightPx);

	return {
		col: 0,
		id: "roi-zoom-0",
		isFullViewport: false,
		norm10kBounds: [x0, y0, x1, y1],
		pixelBounds: {
			height: py1 - py0,
			width: px1 - px0,
			x: px0,
			y: py0,
		},
		row: 0,
	};
}
