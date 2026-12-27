/**
 * Pure-TypeScript 8-DOF planar homography estimator using Hartley-normalized DLT
 * and deterministic RANSAC consensus.
 */

export interface PointCorrespondence {
	readonly x0: number;
	readonly x1: number;
	readonly y0: number;
	readonly y1: number;
}

export interface HomographyRansacOptions {
	readonly inlierThresholdPx?: number | undefined;
	readonly maxIterations?: number | undefined;
	readonly minInliers?: number | undefined;
	readonly seed?: number | undefined;
}

export interface HomographyRansacResult {
	readonly H: Float64Array;
	readonly inlierCount: number;
	readonly inlierIndices: readonly number[];
	readonly rmsErrorPx: number;
}

interface NormTransform {
	readonly cx: number;
	readonly cy: number;
	readonly scale: number;
}

const SINGULAR_EPS = 1e-12;
const MIN_PROJECTIVE_W = 1e-8;
const DEFAULT_SEED = 0x5eed1234;

export function projectHomography(
	H: Float64Array,
	x: number,
	y: number,
): { readonly x: number; readonly y: number } | undefined {
	if (H.length < 9) return undefined;
	const w = H[6]! * x + H[7]! * y + H[8]!;
	if (!Number.isFinite(w) || Math.abs(w) < MIN_PROJECTIVE_W) return undefined;
	const px = (H[0]! * x + H[1]! * y + H[2]!) / w;
	const py = (H[3]! * x + H[4]! * y + H[5]!) / w;
	return Number.isFinite(px) && Number.isFinite(py) ? { x: px, y: py } : undefined;
}

/**
 * Solves an 8x8 linear system A * x = b via Gaussian elimination with partial pivoting.
 */
export function solveLinearSystem8x8(A: Float64Array, b: Float64Array): Float64Array | undefined {
	if (A.length < 64 || b.length < 8) return undefined;
	const m = new Float64Array(A.subarray(0, 64));
	const rhs = new Float64Array(b.subarray(0, 8));

	for (let col = 0; col < 8; col += 1) {
		let pivotRow = col;
		let pivotAbs = Math.abs(m[col * 8 + col]!);
		for (let row = col + 1; row < 8; row += 1) {
			const v = Math.abs(m[row * 8 + col]!);
			if (v > pivotAbs) {
				pivotAbs = v;
				pivotRow = row;
			}
		}
		if (!Number.isFinite(pivotAbs) || pivotAbs < SINGULAR_EPS) return undefined;
		if (pivotRow !== col) {
			for (let k = col; k < 8; k += 1) {
				const tmp = m[col * 8 + k]!;
				m[col * 8 + k] = m[pivotRow * 8 + k]!;
				m[pivotRow * 8 + k] = tmp;
			}
			const tmpB = rhs[col]!;
			rhs[col] = rhs[pivotRow]!;
			rhs[pivotRow] = tmpB;
		}
		const diag = m[col * 8 + col]!;
		for (let row = col + 1; row < 8; row += 1) {
			const factor = m[row * 8 + col]! / diag;
			m[row * 8 + col] = 0;
			for (let k = col + 1; k < 8; k += 1) m[row * 8 + k]! -= factor * m[col * 8 + k]!;
			rhs[row]! -= factor * rhs[col]!;
		}
	}

	const x = new Float64Array(8);
	for (let row = 7; row >= 0; row -= 1) {
		let sum = rhs[row]!;
		for (let k = row + 1; k < 8; k += 1) sum -= m[row * 8 + k]! * x[k]!;
		const diag = m[row * 8 + row]!;
		if (!Number.isFinite(diag) || Math.abs(diag) < SINGULAR_EPS) return undefined;
		const val = sum / diag;
		if (!Number.isFinite(val)) return undefined;
		x[row] = val;
	}
	return x;
}

function normalizePoints(
	pairs: readonly PointCorrespondence[],
	dst: boolean,
): NormTransform | undefined {
	const n = pairs.length;
	let cx = 0;
	let cy = 0;
	for (const p of pairs) {
		cx += dst ? p.x1 : p.x0;
		cy += dst ? p.y1 : p.y0;
	}
	cx /= n;
	cy /= n;
	let meanDist = 0;
	for (const p of pairs) meanDist += Math.hypot((dst ? p.x1 : p.x0) - cx, (dst ? p.y1 : p.y0) - cy);
	meanDist /= n;
	return Number.isFinite(meanDist) && meanDist >= 1e-6
		? { cx, cy, scale: Math.SQRT2 / meanDist }
		: undefined;
}

function multiply3x3(A: Float64Array, B: Float64Array): Float64Array {
	const out = new Float64Array(9);
	for (let r = 0; r < 3; r += 1) {
		for (let c = 0; c < 3; c += 1) {
			out[r * 3 + c] = A[r * 3]! * B[c]! + A[r * 3 + 1]! * B[3 + c]! + A[r * 3 + 2]! * B[6 + c]!;
		}
	}
	return out;
}

function accumulateNormalRow(
	ata: Float64Array,
	atb: Float64Array,
	row: Float64Array,
	rhs: number,
): void {
	for (let i = 0; i < 8; i += 1) {
		const ri = row[i]!;
		if (ri === 0) continue;
		atb[i]! += ri * rhs;
		for (let j = i; j < 8; j += 1) ata[i * 8 + j]! += ri * row[j]!;
	}
}

/**
 * Fits a planar 3x3 homography `(x0, y0) -> (x1, y1)` using Hartley isotropic normalization.
 * Uses exact 8x8 solve for N = 4 and normal-equation least squares (`h_8 = 1`) for N > 4.
 */
export function fitNormalizedHomographyDlt(
	pairs: readonly PointCorrespondence[],
): Float64Array | undefined {
	const n = pairs.length;
	if (n < 4) return undefined;
	const t0 = normalizePoints(pairs, false);
	const t1 = normalizePoints(pairs, true);
	if (t0 === undefined || t1 === undefined) return undefined;

	let hVec: Float64Array | undefined;
	if (n === 4) {
		const A = new Float64Array(64);
		const b = new Float64Array(8);
		for (let i = 0; i < 4; i += 1) {
			const p = pairs[i]!;
			const x0 = t0.scale * (p.x0 - t0.cx);
			const y0 = t0.scale * (p.y0 - t0.cy);
			const x1 = t1.scale * (p.x1 - t1.cx);
			const y1 = t1.scale * (p.y1 - t1.cy);
			const r0 = i * 16;
			A[r0] = x0;
			A[r0 + 1] = y0;
			A[r0 + 2] = 1;
			A[r0 + 6] = -x1 * x0;
			A[r0 + 7] = -x1 * y0;
			b[i * 2] = x1;
			A[r0 + 11] = x0;
			A[r0 + 12] = y0;
			A[r0 + 13] = 1;
			A[r0 + 14] = -y1 * x0;
			A[r0 + 15] = -y1 * y0;
			b[i * 2 + 1] = y1;
		}
		hVec = solveLinearSystem8x8(A, b);
	} else {
		const ata = new Float64Array(64);
		const atb = new Float64Array(8);
		const row = new Float64Array(8);
		for (const p of pairs) {
			const x0 = t0.scale * (p.x0 - t0.cx);
			const y0 = t0.scale * (p.y0 - t0.cy);
			const x1 = t1.scale * (p.x1 - t1.cx);
			const y1 = t1.scale * (p.y1 - t1.cy);
			row.set([x0, y0, 1, 0, 0, 0, -x1 * x0, -x1 * y0]);
			accumulateNormalRow(ata, atb, row, x1);
			row.set([0, 0, 0, x0, y0, 1, -y1 * x0, -y1 * y0]);
			accumulateNormalRow(ata, atb, row, y1);
		}
		for (let i = 0; i < 8; i += 1) {
			for (let j = i + 1; j < 8; j += 1) ata[j * 8 + i] = ata[i * 8 + j]!;
		}
		hVec = solveLinearSystem8x8(ata, atb);
	}
	if (hVec === undefined) return undefined;

	const Hnorm = new Float64Array([
		hVec[0]!,
		hVec[1]!,
		hVec[2]!,
		hVec[3]!,
		hVec[4]!,
		hVec[5]!,
		hVec[6]!,
		hVec[7]!,
		1,
	]);
	const T0 = new Float64Array([
		t0.scale,
		0,
		-t0.scale * t0.cx,
		0,
		t0.scale,
		-t0.scale * t0.cy,
		0,
		0,
		1,
	]);
	const invS1 = 1 / t1.scale;
	const T1Inv = new Float64Array([invS1, 0, t1.cx, 0, invS1, t1.cy, 0, 0, 1]);
	const H = multiply3x3(multiply3x3(T1Inv, Hnorm), T0);
	if (Number.isFinite(H[8]!) && Math.abs(H[8]!) > 1e-9) {
		const norm = H[8]!;
		for (let i = 0; i < 9; i += 1) H[i]! /= norm;
	}
	return H.every((v) => Number.isFinite(v)) ? H : undefined;
}

const triArea2 = (ax: number, ay: number, bx: number, by: number, cx: number, cy: number): number =>
	Math.abs((bx - ax) * (cy - ay) - (by - ay) * (cx - ax));

const QUAD_TRIPLES = [
	[0, 1, 2],
	[0, 1, 3],
	[0, 2, 3],
	[1, 2, 3],
] as const;

function isDegenerateQuad(q: readonly PointCorrespondence[]): boolean {
	for (const [i, j, k] of QUAD_TRIPLES) {
		const a = q[i];
		const b = q[j];
		const c = q[k];
		if (
			!a ||
			!b ||
			!c ||
			triArea2(a.x0, a.y0, b.x0, b.y0, c.x0, c.y0) < 2 ||
			triArea2(a.x1, a.y1, b.x1, b.y1, c.x1, c.y1) < 2
		) {
			return true;
		}
	}
	return false;
}

function evaluateInliers(H: Float64Array, pairs: readonly PointCorrespondence[], threshSq: number) {
	const inlierIndices: number[] = [];
	let sumSq = 0;
	for (let i = 0; i < pairs.length; i += 1) {
		const p = pairs[i]!;
		const proj = projectHomography(H, p.x0, p.y0);
		if (proj === undefined) continue;
		const errSq = (proj.x - p.x1) ** 2 + (proj.y - p.y1) ** 2;
		if (errSq <= threshSq) {
			inlierIndices.push(i);
			sumSq += errSq;
		}
	}
	return {
		inlierIndices,
		rmsErrorPx: inlierIndices.length > 0 ? Math.sqrt(sumSq / inlierIndices.length) : Infinity,
		sumSq,
	};
}

/**
 * Estimates a robust 3x3 homography via deterministic xorshift32 RANSAC and least-squares refit.
 */
export function estimateHomographyRansac(
	pairs: readonly PointCorrespondence[],
	options?: HomographyRansacOptions,
): HomographyRansacResult | undefined {
	const n = pairs.length;
	const minInliers = Math.max(4, options?.minInliers ?? 6);
	if (n < minInliers) return undefined;

	const threshPx = options?.inlierThresholdPx ?? 3.5;
	const threshSq = threshPx * threshPx;
	const maxIter = Math.max(1, options?.maxIterations ?? 240);
	let state = (options?.seed ?? DEFAULT_SEED) >>> 0 || DEFAULT_SEED;
	const nextRand = (): number => {
		state ^= (state << 13) >>> 0;
		state ^= state >>> 17;
		state ^= (state << 5) >>> 0;
		return state >>> 0;
	};

	let bestH: Float64Array | undefined;
	let bestIndices: number[] = [];
	let bestSumSq = Infinity;
	let limit = maxIter;
	let p0 = 0;
	let p1 = 0;
	let p2 = 0;
	let p3 = 0;
	const quad: PointCorrespondence[] = [pairs[0]!, pairs[1]!, pairs[2]!, pairs[3]!];

	for (let iter = 0; iter < limit; iter += 1) {
		p0 = nextRand() % n;
		do p1 = nextRand() % n;
		while (p1 === p0);
		do p2 = nextRand() % n;
		while (p2 === p0 || p2 === p1);
		do p3 = nextRand() % n;
		while (p3 === p0 || p3 === p1 || p3 === p2);
		quad[0] = pairs[p0]!;
		quad[1] = pairs[p1]!;
		quad[2] = pairs[p2]!;
		quad[3] = pairs[p3]!;
		if (isDegenerateQuad(quad)) continue;
		const H = fitNormalizedHomographyDlt(quad);
		if (H === undefined) continue;
		const stats = evaluateInliers(H, pairs, threshSq);
		const count = stats.inlierIndices.length;
		if (count > bestIndices.length || (count === bestIndices.length && stats.sumSq < bestSumSq)) {
			bestH = H;
			bestIndices = stats.inlierIndices;
			bestSumSq = stats.sumSq;
			const ratio = count / n;
			if (ratio > 0.25 && iter >= 24) {
				const needed = Math.ceil(Math.log(1 - 0.995) / Math.log(Math.max(1e-9, 1 - ratio ** 4)));
				limit = Math.min(maxIter, Math.max(40, Math.min(limit, needed)));
			}
		}
	}

	if (bestH === undefined || bestIndices.length < minInliers) return undefined;
	const refitH = fitNormalizedHomographyDlt(bestIndices.map((idx) => pairs[idx]!));
	if (refitH !== undefined) {
		const refit = evaluateInliers(refitH, pairs, threshSq);
		if (refit.inlierIndices.length >= Math.min(bestIndices.length, minInliers)) {
			return {
				H: refitH,
				inlierCount: refit.inlierIndices.length,
				inlierIndices: refit.inlierIndices,
				rmsErrorPx: refit.rmsErrorPx,
			};
		}
	}
	return {
		H: bestH,
		inlierCount: bestIndices.length,
		inlierIndices: bestIndices,
		rmsErrorPx: Math.sqrt(bestSumSq / bestIndices.length),
	};
}
