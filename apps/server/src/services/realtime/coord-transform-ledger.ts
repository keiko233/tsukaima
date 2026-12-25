import {
	COORD_NORM_MAX,
	COORD_ROUNDTRIP_MAX_ERROR_PX,
	CoordLedgerEpochSchema,
	type CoordLedgerEpoch,
	type CoordTransformAuditEntry,
} from "@tsukaima/contracts";

/**
 * [LITERATURE-FIRST] 4-Space Coordinate Transform Ledger (ADR 0018).
 *
 * Grounded in Agent S / UI-TARS production postmortem (Oct 2026) and scrcpy #2190:
 * performs exact f64 composition across model_norm [0,1000] -> content_rect (excluding
 * letterbox/pillarbox and display cutouts) -> logical_viewport -> physical_device,
 * rounding only once at the final integer step and failing closed on OOB / NaN inputs.
 */

export type CoordTransformResult =
	| {
			readonly audit: CoordTransformAuditEntry;
			readonly ok: true;
	  }
	| {
			readonly ok: false;
			readonly reason: "INVALID_COORDINATE" | "ROUNDTRIP_DRIFT_EXCEEDED";
	  };

function rotateNorm(x: number, y: number, rotation: 0 | 90 | 180 | 270): readonly [number, number] {
	switch (rotation) {
		case 0:
			return [x, y];
		case 90:
			return [1 - y, x];
		case 180:
			return [1 - x, 1 - y];
		case 270:
			return [y, 1 - x];
	}
}

function unrotateNorm(
	x: number,
	y: number,
	rotation: 0 | 90 | 180 | 270,
): readonly [number, number] {
	switch (rotation) {
		case 0:
			return [x, y];
		case 90:
			return [y, 1 - x];
		case 180:
			return [1 - x, 1 - y];
		case 270:
			return [1 - y, x];
	}
}

export function transformModelToDevice(
	epochInput: CoordLedgerEpoch,
	modelX: number,
	modelY: number,
): CoordTransformResult {
	const epoch = CoordLedgerEpochSchema.parse(epochInput);
	if (
		!Number.isFinite(modelX) ||
		!Number.isFinite(modelY) ||
		modelX < 0 ||
		modelX > COORD_NORM_MAX ||
		modelY < 0 ||
		modelY > COORD_NORM_MAX
	) {
		return { ok: false, reason: "INVALID_COORDINATE" };
	}

	const u = modelX / COORD_NORM_MAX;
	const v = modelY / COORD_NORM_MAX;
	const [ru, rv] = rotateNorm(u, v, epoch.rotation);

	const maxContentX = Math.max(1, epoch.contentRect.width - 1);
	const maxContentY = Math.max(1, epoch.contentRect.height - 1);
	const physXFloat = epoch.contentRect.x + ru * maxContentX;
	const physYFloat = epoch.contentRect.y + rv * maxContentY;

	const physicalX = Math.round(physXFloat);
	const physicalY = Math.round(physYFloat);

	// Map physical capture coordinate into logical desktop/viewport space with origin offset.
	const scaleX = epoch.logicalViewportSize.width / epoch.physicalCaptureSize.width;
	const scaleY = epoch.logicalViewportSize.height / epoch.physicalCaptureSize.height;
	const logicalX = Math.round(epoch.logicalOriginX + physXFloat * scaleX);
	const logicalY = Math.round(epoch.logicalOriginY + physYFloat * scaleY);

	// Verify round-trip invertibility in physical pixel space (<= 1.0px).
	const invRu = (physicalX - epoch.contentRect.x) / maxContentX;
	const invRv = (physicalY - epoch.contentRect.y) / maxContentY;
	const [invU, invV] = unrotateNorm(invRu, invRv, epoch.rotation);
	const [reRu, reRv] = rotateNorm(invU, invV, epoch.rotation);
	const rePhysX = epoch.contentRect.x + reRu * maxContentX;
	const rePhysY = epoch.contentRect.y + reRv * maxContentY;
	const roundTripErrorPx = Math.hypot(rePhysX - physXFloat, rePhysY - physYFloat);

	if (roundTripErrorPx > COORD_ROUNDTRIP_MAX_ERROR_PX) {
		return { ok: false, reason: "ROUNDTRIP_DRIFT_EXCEEDED" };
	}

	return {
		audit: {
			displayEpoch: epoch.displayEpoch,
			logicalX,
			logicalY,
			modelX,
			modelY,
			physicalX,
			physicalY,
			roundTripErrorPx,
		},
		ok: true,
	};
}

export class CoordTransformLedger {
	#currentEpoch: CoordLedgerEpoch;

	constructor(initialEpoch: CoordLedgerEpoch) {
		this.#currentEpoch = CoordLedgerEpochSchema.parse(initialEpoch);
	}

	get currentEpoch(): CoordLedgerEpoch {
		return this.#currentEpoch;
	}

	updateEpoch(nextEpoch: CoordLedgerEpoch): void {
		this.#currentEpoch = CoordLedgerEpochSchema.parse(nextEpoch);
	}

	transform(modelX: number, modelY: number, expectedEpoch?: number): CoordTransformResult {
		if (expectedEpoch !== undefined && expectedEpoch !== this.#currentEpoch.displayEpoch) {
			return { ok: false, reason: "INVALID_COORDINATE" };
		}
		return transformModelToDevice(this.#currentEpoch, modelX, modelY);
	}
}
