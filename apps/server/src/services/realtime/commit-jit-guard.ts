import type { NormRect10k } from "@tsukaima/contracts";

export type CommitJitReceiptKind = "STATE_READBACK_VERIFIED" | "VISUAL_ONLY";

export interface CommitJitObservationSnapshot {
	readonly a11yDigest?: string | undefined;
	readonly appId: string;
	readonly cols?: number | undefined;
	readonly luminanceGrid?: readonly number[] | undefined;
	readonly occluded?: boolean | undefined;
	readonly overlayPresent?: boolean | undefined;
	readonly packageName?: string | undefined;
	readonly rows?: number | undefined;
	readonly targetBbox10k?: NormRect10k | undefined;
	readonly targetElementId?: string | undefined;
	readonly windowId: string;
}

export interface CommitJitGuardInput {
	readonly chromeWeight?: number | undefined;
	readonly live: CommitJitObservationSnapshot;
	readonly observed: CommitJitObservationSnapshot;
	readonly requireA11yStability?: boolean | undefined;
	readonly roiDriftThreshold?: number | undefined;
	readonly stateReadbackVerified?: boolean | undefined;
}

export interface CommitJitVisualDiff {
	readonly a11yChanged: boolean;
	readonly chromeDelta: number;
	readonly roiDelta: number;
	readonly weightedVisualDelta: number;
}

export type CommitJitGuardDecision =
	| {
			readonly allowAutonomousRetry: false;
			readonly code:
				| "TARGET_OCCLUDED_OR_OVERLAY"
				| "TARGET_PROVENANCE_MISMATCH"
				| "TOCTOU_FOREGROUND_REBIND_ABORT"
				| "VISUAL_ROI_DRIFT_ABORT";
			readonly level: 1 | 2;
			readonly ok: false;
			readonly reason: string;
			readonly receiptKind: CommitJitReceiptKind;
			readonly visualDiff?: CommitJitVisualDiff | undefined;
	  }
	| {
			readonly allowAutonomousRetry: true;
			readonly level: 1 | 2;
			readonly ok: true;
			readonly receiptKind: CommitJitReceiptKind;
			readonly visualDiff?: CommitJitVisualDiff | undefined;
	  };

function isValidRoi10k(roi: NormRect10k): boolean {
	return (
		roi.every((v) => Number.isFinite(v)) &&
		roi[0] >= 0 &&
		roi[1] >= 0 &&
		roi[2] <= 10_000 &&
		roi[3] <= 10_000 &&
		roi[0] < roi[2] &&
		roi[1] < roi[3]
	);
}

function cellIntersectsRoi(
	cellX0: number,
	cellY0: number,
	cellX1: number,
	cellY1: number,
	roi: NormRect10k,
): boolean {
	return cellX0 < roi[2] && cellX1 > roi[0] && cellY0 < roi[3] && cellY1 > roi[1];
}

function computeDimTheChromeDiff(
	observed: CommitJitObservationSnapshot,
	live: CommitJitObservationSnapshot,
	chromeWeight: number,
): CommitJitVisualDiff | undefined {
	const a11yChanged = observed.a11yDigest !== undefined && live.a11yDigest !== observed.a11yDigest;
	const roi = observed.targetBbox10k;
	if (roi !== undefined && !isValidRoi10k(roi)) {
		return {
			a11yChanged,
			chromeDelta: 1,
			roiDelta: 1,
			weightedVisualDelta: 1,
		};
	}

	const a = observed.luminanceGrid;
	const b = live.luminanceGrid;
	if (a === undefined || b === undefined || a.length === 0 || a.length !== b.length) {
		return a11yChanged
			? { a11yChanged: true, chromeDelta: 0, roiDelta: 0, weightedVisualDelta: 0 }
			: undefined;
	}
	const cols = Math.max(
		1,
		Math.trunc(observed.cols ?? live.cols ?? Math.round(Math.sqrt(a.length))),
	);
	const rows = Math.max(1, Math.trunc(observed.rows ?? live.rows ?? Math.ceil(a.length / cols)));
	const safeWeight = Number.isFinite(chromeWeight) ? Math.min(1, Math.max(0, chromeWeight)) : 0.2;
	const maxVal =
		a.some((v) => Number.isFinite(v) && v > 1) || b.some((v) => Number.isFinite(v) && v > 1)
			? 255
			: 1;
	let roiSum = 0;
	let roiCount = 0;
	let chromeSum = 0;
	let chromeCount = 0;
	let weightedSum = 0;
	let weightTotal = 0;

	for (let idx = 0; idx < a.length; idx += 1) {
		const col = idx % cols;
		const row = Math.floor(idx / cols);
		const cx = ((col + 0.5) / cols) * 10_000;
		const cy = ((row + 0.5) / rows) * 10_000;
		const cellX0 = (col / cols) * 10_000;
		const cellX1 = ((col + 1) / cols) * 10_000;
		const cellY0 = (row / rows) * 10_000;
		const cellY1 = ((row + 1) / rows) * 10_000;
		const inRoi =
			roi !== undefined &&
			((cx >= roi[0] && cx <= roi[2] && cy >= roi[1] && cy <= roi[3]) ||
				cellIntersectsRoi(cellX0, cellY0, cellX1, cellY1, roi));
		const av = a[idx];
		const bv = b[idx];
		const delta =
			av !== undefined && bv !== undefined && Number.isFinite(av) && Number.isFinite(bv)
				? Math.min(1, Math.abs(av - bv) / maxVal)
				: 1;
		const w = inRoi ? 1 : safeWeight;
		if (inRoi) {
			roiSum += delta;
			roiCount += 1;
		} else {
			chromeSum += delta;
			chromeCount += 1;
		}
		weightedSum += delta * w;
		weightTotal += w;
	}

	const chromeDelta = chromeCount === 0 ? 0 : Number((chromeSum / chromeCount).toFixed(4));
	const roiDelta =
		roiCount > 0 ? Number((roiSum / roiCount).toFixed(4)) : roi !== undefined ? 1 : 0;
	return {
		a11yChanged,
		chromeDelta,
		roiDelta,
		weightedVisualDelta: weightTotal === 0 ? 0 : Number((weightedSum / weightTotal).toFixed(4)),
	};
}

/**
 * CommitJIT Anti-TOCTOU pre-commit guard (Level 1), Dim-the-Chrome diff (Level 2),
 * and receipt classifier (Level 3). Fails closed when previously observed identity
 * or provenance fields vanish at actuation time or when `targetBbox10k` is malformed.
 */
export function evaluateCommitJitDeviceGuard(input: CommitJitGuardInput): CommitJitGuardDecision {
	const receiptKind: CommitJitReceiptKind =
		input.stateReadbackVerified === true ? "STATE_READBACK_VERIFIED" : "VISUAL_ONLY";
	const { live, observed } = input;
	if (
		live.appId !== observed.appId ||
		live.windowId !== observed.windowId ||
		(observed.packageName !== undefined && live.packageName !== observed.packageName)
	) {
		return {
			allowAutonomousRetry: false,
			code: "TOCTOU_FOREGROUND_REBIND_ABORT",
			level: 1,
			ok: false,
			reason: "foreground_identity_changed_since_observation",
			receiptKind,
		};
	}
	if (live.overlayPresent === true || live.occluded === true) {
		return {
			allowAutonomousRetry: false,
			code: "TARGET_OCCLUDED_OR_OVERLAY",
			level: 1,
			ok: false,
			reason: "target_surface_occluded_or_overlay_present",
			receiptKind,
		};
	}
	if (observed.targetElementId !== undefined && observed.targetElementId !== live.targetElementId) {
		return {
			allowAutonomousRetry: false,
			code: "TARGET_PROVENANCE_MISMATCH",
			level: 1,
			ok: false,
			reason: "target_element_provenance_changed",
			receiptKind,
		};
	}
	const roiThreshold =
		input.roiDriftThreshold !== undefined && Number.isFinite(input.roiDriftThreshold)
			? Math.max(0, input.roiDriftThreshold)
			: 0.15;
	const visualDiff = computeDimTheChromeDiff(observed, live, input.chromeWeight ?? 0.2);
	if (visualDiff !== undefined) {
		if (
			visualDiff.roiDelta >= roiThreshold ||
			(input.requireA11yStability === true && visualDiff.a11yChanged)
		) {
			return {
				allowAutonomousRetry: false,
				code: "VISUAL_ROI_DRIFT_ABORT",
				level: 2,
				ok: false,
				reason:
					input.requireA11yStability === true && visualDiff.a11yChanged
						? "a11y_digest_changed_in_target_window"
						: `roi_visual_delta_${visualDiff.roiDelta}_exceeds_${roiThreshold}`,
				receiptKind,
				visualDiff,
			};
		}
		return { allowAutonomousRetry: true, level: 2, ok: true, receiptKind, visualDiff };
	}
	return { allowAutonomousRetry: true, level: 1, ok: true, receiptKind };
}
