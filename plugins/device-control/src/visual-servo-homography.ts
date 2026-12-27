/**
 * Pure-TypeScript closed-loop visual servo estimator combining 8-DOF planar homography
 * RANSAC with Sobel-gradient ZNCC and Jacobian-warped local elevation-parallax refinement.
 *
 * Sobel gradient magnitude (0.72) alongside luminance (0.28) stays invariant when drag-mode
 * highlight overlays recolor valid tiles without moving their structural borders.
 */
import {
	estimateHomographyRansac,
	projectHomography,
	type PointCorrespondence,
} from "./homography-ransac.ts";
import { downscaleRgbaSurface, type RgbaSurface } from "./som-renderer.ts";
import {
	buildFeaturePlane,
	buildSmoothedCoarsePlane,
	computeSurfaceDiffRatio,
	detectCornersInWorldBand,
	estimateGlobalShiftCoarse,
	extractPatchTemplate,
	scorePatchAt,
	type CoarseFeaturePlane,
	type FeaturePlane,
	type Keypoint,
} from "./visual-servo-features.ts";
import { refineWithJacobianZncc } from "./visual-servo-refine.ts";

export { computeSurfaceDiffRatio };

export interface EstimateTiltedTargetInput {
	readonly afterSurface: RgbaSurface;
	readonly beforeSurface: RgbaSurface;
	readonly excludeHudBands?:
		| { readonly bottomRatio: number; readonly topRatio: number }
		| undefined;
	readonly fingerMaskPoint1k?: { readonly x: number; readonly y: number } | undefined;
	readonly maxWorkingWidth?: number | undefined;
	readonly minConfidence?: number | undefined;
	readonly searchRadius1k?: number | undefined;
	readonly targetBeforeTilt1k: { readonly x: number; readonly y: number };
}

export interface EstimateTiltedTargetResult {
	readonly confidence?: number | undefined;
	readonly correctedTarget1k?: { readonly x: number; readonly y: number } | undefined;
	readonly error?: string | undefined;
	readonly homographyPredicted1k?: { readonly x: number; readonly y: number } | undefined;
	readonly inlierCount?: number | undefined;
	readonly ok: boolean;
	readonly shiftVector1k?: { readonly dx: number; readonly dy: number } | undefined;
	readonly znccScore?: number | undefined;
}

const DEFAULT_MAX_WORKING_WIDTH = 320;
const FINGER_MASK_RADIUS_1K = 75;
const MATCH_MIN_CORR = 0.42;
const MATCH_DISTINCT_MARGIN = 0.035;
const MIN_INLIERS = 6;
const MIN_LOCAL_ZNCC = 0.25;
const round1 = (v: number): number => Math.round(v * 10) / 10;

function makeFingerMask(
	width: number,
	height: number,
	pt: { readonly x: number; readonly y: number } | undefined,
): (x: number, y: number) => boolean {
	if (pt === undefined) return () => false;
	const sx = 1_000 / width;
	const sy = 1_000 / height;
	const r2 = FINGER_MASK_RADIUS_1K * FINGER_MASK_RADIUS_1K;
	return (x, y) => (x * sx - pt.x) ** 2 + (y * sy - pt.y) ** 2 < r2;
}

function matchKeypointsCoarseToFine(
	p0Fine: FeaturePlane,
	p1Fine: FeaturePlane,
	p0Coarse: CoarseFeaturePlane,
	p1Coarse: CoarseFeaturePlane,
	keypoints: readonly Keypoint[],
	worldTopFine: number,
	worldBottomFine: number,
	fingerMaskPoint1k: { readonly x: number; readonly y: number } | undefined,
): PointCorrespondence[] {
	const sx = p0Coarse.width / p0Fine.width;
	const sy = p0Coarse.height / p0Fine.height;
	const isx = p0Fine.width / p0Coarse.width;
	const isy = p0Fine.height / p0Coarse.height;
	const fineR = 4;
	const coarseR = 2;
	const topC = Math.floor(worldTopFine * sy);
	const botC = Math.ceil(worldBottomFine * sy);
	const globalShift = estimateGlobalShiftCoarse(p0Coarse, p1Coarse, topC, botC);
	const localW = Math.max(15, Math.round(p0Coarse.width * 0.11));
	const localH = Math.max(9, Math.round(p0Coarse.height * 0.11));
	const maskedC = makeFingerMask(p1Coarse.width, p1Coarse.height, fingerMaskPoint1k);
	const maskedF = makeFingerMask(p1Fine.width, p1Fine.height, fingerMaskPoint1k);
	const matches: PointCorrespondence[] = [];

	for (const kp of keypoints) {
		const cx0 = Math.min(p0Coarse.width - 1 - coarseR, Math.max(coarseR, Math.round(kp.x * sx)));
		const cy0 = Math.min(p0Coarse.height - 1 - coarseR, Math.max(coarseR, Math.round(kp.y * sy)));
		const coarseTpl = extractPatchTemplate(p0Coarse, cx0, cy0, coarseR);
		if (coarseTpl === undefined) continue;
		const scx = cx0 + globalShift.dx;
		const scy = cy0 + globalShift.dy;
		const xLo = Math.max(coarseR, scx - localW);
		const xHi = Math.min(p1Coarse.width - 1 - coarseR, scx + localW);
		const yLo = Math.max(coarseR, topC + coarseR, scy - localH);
		const yHi = Math.min(p1Coarse.height - 1 - coarseR, botC - coarseR, scy + localH);
		if (xLo > xHi || yLo > yHi) continue;

		let bestS = -2;
		let bestX = cx0;
		let bestY = cy0;
		let secS = -2;
		let secX = cx0;
		let secY = cy0;
		// Stride-2 sweep over the [1,2,1]-smoothed coarse plane, then ±1 coarse polish.
		for (let y = yLo; y <= yHi; y += 2) {
			for (let x = xLo; x <= xHi; x += 2) {
				if (maskedC(x, y)) continue;
				const s = scorePatchAt(p1Coarse, coarseTpl, x, y);
				if (s > bestS) {
					if ((x - bestX) ** 2 + (y - bestY) ** 2 >= 25) {
						secS = bestS;
						secX = bestX;
						secY = bestY;
					}
					bestS = s;
					bestX = x;
					bestY = y;
				} else if (s > secS && (x - bestX) ** 2 + (y - bestY) ** 2 >= 25) {
					secS = s;
					secX = x;
					secY = y;
				}
			}
		}
		if (bestS < 0.28) continue;
		const fineTpl = extractPatchTemplate(p0Fine, kp.x, kp.y, fineR);
		if (fineTpl === undefined) continue;

		const polishCoarse = (px: number, py: number) => {
			let ps = -2;
			let rx = px;
			let ry = py;
			for (let y = Math.max(yLo, py - 1); y <= Math.min(yHi, py + 1); y += 1) {
				for (let x = Math.max(xLo, px - 1); x <= Math.min(xHi, px + 1); x += 1) {
					if (maskedC(x, y)) continue;
					const s = scorePatchAt(p1Coarse, coarseTpl, x, y);
					if (s > ps) {
						ps = s;
						rx = x;
						ry = y;
					}
				}
			}
			return { x: rx, y: ry };
		};
		const cBest = polishCoarse(bestX, bestY);
		const cSec = secS > -1.5 ? polishCoarse(secX, secY) : undefined;

		const refine = (bx: number, by: number) => {
			const fxC = Math.round(bx * isx);
			const fyC = Math.round(by * isy);
			const rx0 = Math.max(fineR, fxC - 2);
			const rx1 = Math.min(p1Fine.width - 1 - fineR, fxC + 2);
			const ry0 = Math.max(fineR, worldTopFine + fineR, fyC - 2);
			const ry1 = Math.min(p1Fine.height - 1 - fineR, worldBottomFine - fineR, fyC + 2);
			let peakS = -2;
			let peakX = fxC;
			let peakY = fyC;
			for (let y = ry0; y <= ry1; y += 1) {
				for (let x = rx0; x <= rx1; x += 1) {
					if (maskedF(x, y)) continue;
					const s = scorePatchAt(p1Fine, fineTpl, x, y);
					if (s > peakS) {
						peakS = s;
						peakX = x;
						peakY = y;
					}
				}
			}
			return { s: peakS, x: peakX, y: peakY };
		};

		const fineBest = refine(cBest.x, cBest.y);
		if (fineBest.s < MATCH_MIN_CORR) continue;
		if (cSec !== undefined) {
			const fineSec = refine(cSec.x, cSec.y);
			if (
				(fineSec.x - fineBest.x) ** 2 + (fineSec.y - fineBest.y) ** 2 >= 64 &&
				fineBest.s - fineSec.s < MATCH_DISTINCT_MARGIN
			) {
				continue;
			}
		}
		matches.push({ x0: kp.x, x1: fineBest.x, y0: kp.y, y1: fineBest.y });
	}
	return matches;
}

/**
 * Estimates the tilted + parallax-shifted drop coordinate corresponding to `targetBeforeTilt1k`.
 */
export function estimateTiltedTargetCoordinate(
	input: EstimateTiltedTargetInput,
): EstimateTiltedTargetResult {
	const maxWidth = input.maxWorkingWidth ?? DEFAULT_MAX_WORKING_WIDTH;
	const w0 = downscaleRgbaSurface(input.beforeSurface, maxWidth);
	const w1 = downscaleRgbaSurface(input.afterSurface, maxWidth);
	if (w0.width !== w1.width || w0.height !== w1.height || w0.width < 32 || w0.height < 32) {
		return { error: "visual_servo_lost_track", ok: false };
	}
	const worldTop = Math.ceil(w0.height * (input.excludeHudBands?.topRatio ?? 0.1));
	const worldBottom = Math.floor(w0.height * (1 - (input.excludeHudBands?.bottomRatio ?? 0.22)));
	if (worldBottom - worldTop < 24) return { error: "visual_servo_lost_track", ok: false };

	const p0Fine = buildFeaturePlane(w0);
	const p1Fine = buildFeaturePlane(w1);
	const keypoints = detectCornersInWorldBand(p0Fine, worldTop, worldBottom, 5);
	const matches = matchKeypointsCoarseToFine(
		p0Fine,
		p1Fine,
		buildSmoothedCoarsePlane(p0Fine),
		buildSmoothedCoarsePlane(p1Fine),
		keypoints,
		worldTop,
		worldBottom,
		input.fingerMaskPoint1k,
	);
	if (matches.length < MIN_INLIERS) {
		return { error: "visual_servo_lost_track", inlierCount: 0, ok: false };
	}

	const ransac = estimateHomographyRansac(matches, {
		inlierThresholdPx: 3.5,
		maxIterations: 240,
		minInliers: MIN_INLIERS,
		seed: 0x5eed1234,
	});
	if (ransac === undefined || ransac.inlierCount < MIN_INLIERS) {
		return { error: "visual_servo_lost_track", inlierCount: ransac?.inlierCount ?? 0, ok: false };
	}
	const tx0 = (input.targetBeforeTilt1k.x / 1_000) * w0.width;
	const ty0 = (input.targetBeforeTilt1k.y / 1_000) * w0.height;
	const projected = projectHomography(ransac.H, tx0, ty0);
	if (projected === undefined) {
		return { error: "visual_servo_lost_track", inlierCount: ransac.inlierCount, ok: false };
	}
	const homographyPredicted1k = {
		x: round1((projected.x / w1.width) * 1_000),
		y: round1((projected.y / w1.height) * 1_000),
	};
	const refined = refineWithJacobianZncc(
		p0Fine,
		p1Fine,
		ransac.H,
		tx0,
		ty0,
		projected.x,
		projected.y,
		input.searchRadius1k ?? 70,
	);
	if (refined === undefined) {
		return {
			error: "visual_servo_lost_track",
			homographyPredicted1k,
			inlierCount: ransac.inlierCount,
			ok: false,
		};
	}

	const rawX1k = (refined.qx / w1.width) * 1_000;
	const rawY1k = (refined.qy / w1.height) * 1_000;
	const confidence =
		Math.round(
			Math.min(
				1,
				Math.max(
					0,
					0.35 * Math.min(1, ransac.inlierCount / 20) +
						0.25 * (ransac.inlierCount / matches.length) +
						0.4 * Math.min(1, Math.max(0, (refined.zncc - 0.15) / 0.7)),
				),
			) * 1_000,
		) / 1_000;
	const znccScore = Math.round(refined.zncc * 1_000) / 1_000;
	if (
		refined.zncc < MIN_LOCAL_ZNCC ||
		confidence < (input.minConfidence ?? 0.52) ||
		rawX1k < 0 ||
		rawX1k > 1_000 ||
		rawY1k < 0 ||
		rawY1k > 1_000
	) {
		return {
			confidence,
			error: "visual_servo_lost_track",
			homographyPredicted1k,
			inlierCount: ransac.inlierCount,
			ok: false,
			znccScore,
		};
	}
	const correctedTarget1k = { x: round1(rawX1k), y: round1(rawY1k) };
	return {
		confidence,
		correctedTarget1k,
		homographyPredicted1k,
		inlierCount: ransac.inlierCount,
		ok: true,
		shiftVector1k: {
			dx: round1(correctedTarget1k.x - input.targetBeforeTilt1k.x),
			dy: round1(correctedTarget1k.y - input.targetBeforeTilt1k.y),
		},
		znccScore,
	};
}
