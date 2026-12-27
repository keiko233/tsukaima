/**
 * Feature extraction primitives for visual-servoed homography tracking:
 * luminance + 3x3 Sobel gradient magnitude planes, alias-free smoothed coarse pyramid,
 * whole-board macro-shift estimation, cell-NMS Shi-Tomasi corners, and ZNCC patch scoring.
 */
import { downscaleRgbaSurface, type RgbaSurface } from "./som-renderer.ts";

export interface FeaturePlane {
	readonly grad: Float32Array;
	readonly gx: Float32Array;
	readonly gy: Float32Array;
	readonly height: number;
	readonly luma: Float32Array;
	readonly width: number;
}

export interface CoarseFeaturePlane {
	readonly grad: Float32Array;
	readonly height: number;
	readonly luma: Float32Array;
	readonly width: number;
}

export interface Keypoint {
	readonly response: number;
	readonly x: number;
	readonly y: number;
}

export interface NormalizedTemplate {
	readonly gradUnit: Float32Array;
	readonly hasGrad: boolean;
	readonly hasLuma: boolean;
	readonly lumaUnit: Float32Array;
	readonly radius: number;
}

export const GRAD_WEIGHT = 0.72;
export const LUMA_WEIGHT = 0.28;
const DIFF_WORKING_WIDTH = 160;
const MAX_KEYPOINTS = 72;

export function buildFeaturePlane(surface: RgbaSurface): FeaturePlane {
	const { data, height, width } = surface;
	const n = width * height;
	const luma = new Float32Array(n);
	for (let i = 0, p = 0; i < n; i += 1, p += 4) {
		luma[i] = 0.299 * data[p]! + 0.587 * data[p + 1]! + 0.114 * data[p + 2]!;
	}
	const gx = new Float32Array(n);
	const gy = new Float32Array(n);
	const grad = new Float32Array(n);
	for (let y = 1; y < height - 1; y += 1) {
		const ru = (y - 1) * width;
		const r = y * width;
		const rd = (y + 1) * width;
		for (let x = 1; x < width - 1; x += 1) {
			const dx =
				-luma[ru + x - 1]! +
				luma[ru + x + 1]! -
				2 * luma[r + x - 1]! +
				2 * luma[r + x + 1]! -
				luma[rd + x - 1]! +
				luma[rd + x + 1]!;
			const dy =
				-luma[ru + x - 1]! -
				2 * luma[ru + x]! -
				luma[ru + x + 1]! +
				luma[rd + x - 1]! +
				2 * luma[rd + x]! +
				luma[rd + x + 1]!;
			const idx = r + x;
			gx[idx] = dx;
			gy[idx] = dy;
			grad[idx] = Math.sqrt(dx * dx + dy * dy);
		}
	}
	return { grad, gx, gy, height, luma, width };
}

function blurSeparable121(src: Float32Array, width: number, height: number): Float32Array {
	const tmp = new Float32Array(width * height);
	const out = new Float32Array(width * height);
	for (let y = 0; y < height; y += 1) {
		const r = y * width;
		tmp[r] = src[r]!;
		tmp[r + width - 1] = src[r + width - 1]!;
		for (let x = 1; x < width - 1; x += 1) {
			tmp[r + x] = 0.25 * src[r + x - 1]! + 0.5 * src[r + x]! + 0.25 * src[r + x + 1]!;
		}
	}
	for (let y = 1; y < height - 1; y += 1) {
		const ru = (y - 1) * width;
		const r = y * width;
		const rd = (y + 1) * width;
		for (let x = 0; x < width; x += 1) {
			out[r + x] = 0.25 * tmp[ru + x]! + 0.5 * tmp[r + x]! + 0.25 * tmp[rd + x]!;
		}
	}
	return out;
}

/**
 * Builds an alias-free 2x box-averaged + [1,2,1]-smoothed coarse plane from a higher-res
 * feature plane so thin structural edges remain intact during coarse search.
 */
export function buildSmoothedCoarsePlane(fine: CoarseFeaturePlane): CoarseFeaturePlane {
	const cw = Math.max(16, fine.width >> 1);
	const ch = Math.max(16, fine.height >> 1);
	const gradRaw = new Float32Array(cw * ch);
	const lumaRaw = new Float32Array(cw * ch);
	const fw = fine.width;
	for (let cy = 0; cy < ch; cy += 1) {
		const fy = cy * 2;
		const r0 = fy * fw;
		const r1 = (fy + 1) * fw;
		const dst = cy * cw;
		for (let cx = 0; cx < cw; cx += 1) {
			const fx = cx * 2;
			gradRaw[dst + cx] =
				0.25 *
				(fine.grad[r0 + fx]! +
					fine.grad[r0 + fx + 1]! +
					fine.grad[r1 + fx]! +
					fine.grad[r1 + fx + 1]!);
			lumaRaw[dst + cx] =
				0.25 *
				(fine.luma[r0 + fx]! +
					fine.luma[r0 + fx + 1]! +
					fine.luma[r1 + fx]! +
					fine.luma[r1 + fx + 1]!);
		}
	}
	return {
		grad: blurSeparable121(gradRaw, cw, ch),
		height: ch,
		luma: blurSeparable121(lumaRaw, cw, ch),
		width: cw,
	};
}

/**
 * Finds the global macro translation `(dx, dy)` in `p0Coarse` pixel units by correlating
 * the world-band gradient envelope at half-coarse (~80px) resolution, preventing periodic
 * single-tile aliasing during local corner matching.
 */
export function estimateGlobalShiftCoarse(
	p0Coarse: CoarseFeaturePlane,
	p1Coarse: CoarseFeaturePlane,
	topC: number,
	botC: number,
): { readonly dx: number; readonly dy: number } {
	const m0 = buildSmoothedCoarsePlane(p0Coarse);
	const m1 = buildSmoothedCoarsePlane(p1Coarse);
	const w = m0.width;
	const h = m0.height;
	const y0 = Math.max(1, Math.floor(topC * 0.5) + 1);
	const y1 = Math.min(h - 2, Math.ceil(botC * 0.5) - 1);
	const maxDx = Math.round(w * 0.3);
	const maxDy = Math.round(h * 0.3);
	let bestScore = -Infinity;
	let bestDx = 0;
	let bestDy = 0;

	for (let dy = -maxDy; dy <= maxDy; dy += 1) {
		for (let dx = -maxDx; dx <= maxDx; dx += 1) {
			const syStart = Math.max(y0, y0 - dy);
			const syEnd = Math.min(y1, y1 - dy);
			const sxStart = Math.max(1, 1 - dx);
			const sxEnd = Math.min(w - 2, w - 2 - dx);
			if (syEnd - syStart < 6 || sxEnd - sxStart < 10) continue;
			let dot = 0;
			let s0 = 0;
			let s1 = 0;
			for (let y = syStart; y <= syEnd; y += 2) {
				const r0 = y * w;
				const r1 = (y + dy) * w;
				for (let x = sxStart; x <= sxEnd; x += 2) {
					const a = m0.grad[r0 + x]!;
					const b = m1.grad[r1 + x + dx]!;
					dot += a * b;
					s0 += a * a;
					s1 += b * b;
				}
			}
			const denom = Math.sqrt(s0 * s1);
			const score = denom > 1e-3 ? dot / denom : -1;
			if (score > bestScore) {
				bestScore = score;
				bestDx = dx;
				bestDy = dy;
			}
		}
	}
	return { dx: bestDx * 2, dy: bestDy * 2 };
}

export function extractPatchTemplate(
	plane: CoarseFeaturePlane,
	cx: number,
	cy: number,
	radius: number,
): NormalizedTemplate | undefined {
	const count = (radius * 2 + 1) ** 2;
	const gradUnit = new Float32Array(count);
	const lumaUnit = new Float32Array(count);
	let gMean = 0;
	let lMean = 0;
	let idx = 0;
	for (let oy = -radius; oy <= radius; oy += 1) {
		let pos = (cy + oy) * plane.width + cx - radius;
		for (let ox = -radius; ox <= radius; ox += 1, pos += 1, idx += 1) {
			const gv = plane.grad[pos]!;
			const lv = plane.luma[pos]!;
			gradUnit[idx] = gv;
			lumaUnit[idx] = lv;
			gMean += gv;
			lMean += lv;
		}
	}
	gMean /= count;
	lMean /= count;
	let gVar = 0;
	let lVar = 0;
	for (let i = 0; i < count; i += 1) {
		const gd = gradUnit[i]! - gMean;
		const ld = lumaUnit[i]! - lMean;
		gradUnit[i] = gd;
		lumaUnit[i] = ld;
		gVar += gd * gd;
		lVar += ld * ld;
	}
	const gNorm = Math.sqrt(gVar);
	const lNorm = Math.sqrt(lVar);
	const hasGrad = gNorm > 1e-3;
	const hasLuma = lNorm > 1e-3;
	if (!hasGrad && !hasLuma) return undefined;
	if (hasGrad) for (let i = 0; i < count; i += 1) gradUnit[i]! /= gNorm;
	if (hasLuma) for (let i = 0; i < count; i += 1) lumaUnit[i]! /= lNorm;
	return { gradUnit, hasGrad, hasLuma, lumaUnit, radius };
}

export function scorePatchAt(
	plane: CoarseFeaturePlane,
	tpl: NormalizedTemplate,
	cx: number,
	cy: number,
): number {
	const r = tpl.radius;
	const w = plane.width;
	const gBuf = plane.grad;
	const lBuf = plane.luma;
	const gTpl = tpl.gradUnit;
	const lTpl = tpl.lumaUnit;
	const count = gTpl.length;
	let gSum = 0;
	let gSq = 0;
	let lSum = 0;
	let lSq = 0;
	let gDot = 0;
	let lDot = 0;
	let idx = 0;
	for (let oy = -r; oy <= r; oy += 1) {
		let pos = (cy + oy) * w + cx - r;
		for (let ox = -r; ox <= r; ox += 1, pos += 1, idx += 1) {
			const gv = gBuf[pos]!;
			const lv = lBuf[pos]!;
			gSum += gv;
			gSq += gv * gv;
			lSum += lv;
			lSq += lv * lv;
			gDot += gv * gTpl[idx]!;
			lDot += lv * lTpl[idx]!;
		}
	}
	const gVar = gSq - (gSum * gSum) / count;
	const lVar = lSq - (lSum * lSum) / count;
	const gCorr = tpl.hasGrad && gVar > 1e-3 ? gDot / Math.sqrt(gVar) : 0;
	const lCorr = tpl.hasLuma && lVar > 1e-3 ? lDot / Math.sqrt(lVar) : 0;
	return GRAD_WEIGHT * gCorr + LUMA_WEIGHT * lCorr;
}

export function detectCornersInWorldBand(
	plane: FeaturePlane,
	worldTop: number,
	worldBottom: number,
	margin: number,
): Keypoint[] {
	const { gx, gy, height, width } = plane;
	const yMin = Math.max(margin, worldTop + margin);
	const yMax = Math.min(height - 1 - margin, worldBottom - margin);
	const xMin = margin;
	const xMax = width - 1 - margin;
	if (yMax - yMin < 8 || xMax - xMin < 8) return [];

	const cols = 12;
	const rows = 6;
	const cellW = (xMax - xMin + 1) / cols;
	const cellH = (yMax - yMin + 1) / rows;
	const bestByCell = Array.from<Keypoint | undefined>({ length: cols * rows });
	const scoreBuf = new Float32Array(width * height);

	for (let y = yMin; y <= yMax; y += 1) {
		const row = y * width;
		for (let x = xMin; x <= xMax; x += 1) {
			const c = row + x;
			if (Math.abs(gx[c]!) + Math.abs(gy[c]!) < 20) continue;
			let sxx = 0;
			let sxy = 0;
			let syy = 0;
			for (let oy = -1; oy <= 1; oy += 1) {
				let pos = (y + oy) * width + x - 1;
				for (let ox = -1; ox <= 1; ox += 1, pos += 1) {
					const dx = gx[pos]!;
					const dy = gy[pos]!;
					sxx += dx * dx;
					sxy += dx * dy;
					syy += dy * dy;
				}
			}
			const diff = sxx - syy;
			scoreBuf[c] = 0.5 * (sxx + syy - Math.sqrt(diff * diff + 4 * sxy * sxy));
		}
	}

	for (let y = yMin; y <= yMax; y += 1) {
		const row = y * width;
		for (let x = xMin; x <= xMax; x += 1) {
			const val = scoreBuf[row + x]!;
			if (
				val < 600 ||
				val < scoreBuf[row + x - 1]! ||
				val < scoreBuf[row + x + 1]! ||
				val < scoreBuf[row - width + x]! ||
				val < scoreBuf[row + width + x]!
			) {
				continue;
			}
			const cellIdx =
				Math.min(rows - 1, Math.floor((y - yMin) / cellH)) * cols +
				Math.min(cols - 1, Math.floor((x - xMin) / cellW));
			const prev = bestByCell[cellIdx];
			if (prev === undefined || val > prev.response) bestByCell[cellIdx] = { response: val, x, y };
		}
	}

	return bestByCell
		.filter((kp): kp is Keypoint => kp !== undefined)
		.toSorted((a, b) => b.response - a.response)
		.slice(0, MAX_KEYPOINTS);
}

/**
 * Computes mean normalized absolute luma difference in [0, 1] on <=160px downscaled frames.
 */
export function computeSurfaceDiffRatio(a: RgbaSurface, b: RgbaSurface): number {
	const sa = downscaleRgbaSurface(a, DIFF_WORKING_WIDTH);
	const sb = downscaleRgbaSurface(b, DIFF_WORKING_WIDTH);
	if (sa.width !== sb.width || sa.height !== sb.height || sa.width === 0 || sa.height === 0) {
		return 1;
	}
	const count = sa.width * sa.height;
	let diffSum = 0;
	for (let i = 0; i < count * 4; i += 4) {
		const la = 0.299 * sa.data[i]! + 0.587 * sa.data[i + 1]! + 0.114 * sa.data[i + 2]!;
		const lb = 0.299 * sb.data[i]! + 0.587 * sb.data[i + 1]! + 0.114 * sb.data[i + 2]!;
		diffSum += Math.abs(la - lb);
	}
	return diffSum / (count * 255);
}
