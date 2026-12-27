/**
 * Local Jacobian-warped Sobel-gradient ZNCC refinement around a homography-predicted
 * point to recover elevated-platform vertical parallax without periodic-tile aliasing.
 */
import { GRAD_WEIGHT, LUMA_WEIGHT, type FeaturePlane } from "./visual-servo-features.ts";

const LOCAL_PRIOR_LAMBDA = 0.1;

function parabolicOffset(l: number, c: number, r: number): number {
	const d = l - 2 * c + r;
	return d < -1e-6 ? Math.min(0.5, Math.max(-0.5, (0.5 * (l - r)) / d)) : 0;
}

function sampleBilinear(buf: Float32Array, w: number, h: number, x: number, y: number): number {
	const cx = x < 0 ? 0 : x > w - 1.0001 ? w - 1.0001 : x;
	const cy = y < 0 ? 0 : y > h - 1.0001 ? h - 1.0001 : y;
	const x0 = cx | 0;
	const y0 = cy | 0;
	const fx = cx - x0;
	const fy = cy - y0;
	const r0 = y0 * w + x0;
	const r1 = r0 + w;
	return (
		(buf[r0]! * (1 - fx) + buf[r0 + 1]! * fx) * (1 - fy) +
		(buf[r1]! * (1 - fx) + buf[r1 + 1]! * fx) * fy
	);
}

function buildWarpedOffsets(H: Float64Array, tx0: number, ty0: number, radius: number) {
	const u = H[0]! * tx0 + H[1]! * ty0 + H[2]!;
	const v = H[3]! * tx0 + H[4]! * ty0 + H[5]!;
	const w = H[6]! * tx0 + H[7]! * ty0 + H[8]!;
	let [j00, j01, j10, j11] = [1, 0, 0, 1];
	const w2 = w * w;
	if (Number.isFinite(w2) && w2 > 1e-12) {
		const c00 = (H[0]! * w - u * H[6]!) / w2;
		const c01 = (H[1]! * w - u * H[7]!) / w2;
		const c10 = (H[3]! * w - v * H[6]!) / w2;
		const c11 = (H[4]! * w - v * H[7]!) / w2;
		const det = Math.abs(c00 * c11 - c01 * c10);
		if (Number.isFinite(det) && det >= 0.2 && det <= 5) {
			j00 = c00;
			j01 = c01;
			j10 = c10;
			j11 = c11;
		}
	}
	const count = (radius * 2 + 1) ** 2;
	const wx = new Float32Array(count);
	const wy = new Float32Array(count);
	for (let oy = -radius, i = 0; oy <= radius; oy += 1) {
		for (let ox = -radius; ox <= radius; ox += 1, i += 1) {
			wx[i] = j00 * ox + j01 * oy;
			wy[i] = j10 * ox + j11 * oy;
		}
	}
	return { wx, wy };
}

export function refineWithJacobianZncc(
	p0: FeaturePlane,
	p1: FeaturePlane,
	H: Float64Array,
	tx0: number,
	ty0: number,
	predX: number,
	predY: number,
	searchRadius1k: number,
): { readonly qx: number; readonly qy: number; readonly zncc: number } | undefined {
	const radius = 6;
	const count = (radius * 2 + 1) ** 2;
	const gTpl = new Float32Array(count);
	const lTpl = new Float32Array(count);
	let gMean = 0;
	let lMean = 0;
	for (let oy = -radius, i = 0; oy <= radius; oy += 1) {
		for (let ox = -radius; ox <= radius; ox += 1, i += 1) {
			const gv = sampleBilinear(p0.grad, p0.width, p0.height, tx0 + ox, ty0 + oy);
			const lv = sampleBilinear(p0.luma, p0.width, p0.height, tx0 + ox, ty0 + oy);
			gTpl[i] = gv;
			lTpl[i] = lv;
			gMean += gv;
			lMean += lv;
		}
	}
	gMean /= count;
	lMean /= count;
	let gVar = 0;
	let lVar = 0;
	for (let i = 0; i < count; i += 1) {
		const gd = gTpl[i]! - gMean;
		const ld = lTpl[i]! - lMean;
		gTpl[i] = gd;
		lTpl[i] = ld;
		gVar += gd * gd;
		lVar += ld * ld;
	}
	const gNorm = Math.sqrt(gVar);
	const lNorm = Math.sqrt(lVar);
	if (gNorm < 1e-3 && lNorm < 1e-3) return undefined;
	if (gNorm > 1e-3) for (let i = 0; i < count; i += 1) gTpl[i]! /= gNorm;
	if (lNorm > 1e-3) for (let i = 0; i < count; i += 1) lTpl[i]! /= lNorm;

	const { wx, wy } = buildWarpedOffsets(H, tx0, ty0, radius);
	const rx = Math.max(4, (searchRadius1k / 1_000) * p1.width);
	const ry = Math.max(4, (searchRadius1k / 1_000) * p1.height);
	const scoreAt = (qx: number, qy: number) => {
		let gSum = 0;
		let gSq = 0;
		let lSum = 0;
		let lSq = 0;
		let gDot = 0;
		let lDot = 0;
		for (let i = 0; i < count; i += 1) {
			const sx = qx + wx[i]!;
			const sy = qy + wy[i]!;
			const gv = sampleBilinear(p1.grad, p1.width, p1.height, sx, sy);
			const lv = sampleBilinear(p1.luma, p1.width, p1.height, sx, sy);
			gSum += gv;
			gSq += gv * gv;
			lSum += lv;
			lSq += lv * lv;
			gDot += gv * gTpl[i]!;
			lDot += lv * lTpl[i]!;
		}
		const cg = gSq - (gSum * gSum) / count;
		const cl = lSq - (lSum * lSum) / count;
		const gC = gNorm > 1e-3 && cg > 1e-3 ? gDot / Math.sqrt(cg) : 0;
		const lC = lNorm > 1e-3 && cl > 1e-3 ? lDot / Math.sqrt(cl) : 0;
		const raw = Math.min(1, Math.max(-1, GRAD_WEIGHT * gC + LUMA_WEIGHT * lC));
		const prior = ((qx - predX) / rx) ** 2 + ((qy - predY) / ry) ** 2;
		return { obj: raw - LOCAL_PRIOR_LAMBDA * prior, raw };
	};

	let bestObj = -Infinity;
	let bestRaw = -1;
	let bestX = Math.round(predX);
	let bestY = Math.round(predY);
	const sweep = (cx: number, cy: number, rxI: number, ryI: number, step: number) => {
		for (let dy = -ryI; dy <= ryI; dy += step) {
			const qy = cy + dy;
			if (qy < 0 || qy >= p1.height) continue;
			const ny2 = ((qy - predY) / ry) ** 2;
			for (let dx = -rxI; dx <= rxI; dx += step) {
				const qx = cx + dx;
				if (qx < 0 || qx >= p1.width || ((qx - predX) / rx) ** 2 + ny2 > 1) continue;
				const s = scoreAt(qx, qy);
				if (s.obj > bestObj) {
					bestObj = s.obj;
					bestRaw = s.raw;
					bestX = qx;
					bestY = qy;
				}
			}
		}
	};
	// Stride-2 sweep across the disk followed by dense 1px refinement around the winning peak.
	sweep(bestX, bestY, Math.ceil(rx), Math.ceil(ry), 2);
	sweep(bestX, bestY, 2, 2, 1);
	if (!Number.isFinite(bestObj)) return undefined;

	const subX =
		bestX > 0 && bestX < p1.width - 1
			? parabolicOffset(scoreAt(bestX - 1, bestY).obj, bestObj, scoreAt(bestX + 1, bestY).obj)
			: 0;
	const subY =
		bestY > 0 && bestY < p1.height - 1
			? parabolicOffset(scoreAt(bestX, bestY - 1).obj, bestObj, scoreAt(bestX, bestY + 1).obj)
			: 0;
	return { qx: bestX + subX, qy: bestY + subY, zncc: bestRaw };
}
