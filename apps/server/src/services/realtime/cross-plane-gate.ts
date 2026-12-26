import {
	type CrossPlaneGateInput,
	type GeometryStamp,
	clampUnitInterval,
	computeGeometryHash,
	rotateNormalizedPoint,
	unrotateNormalizedPoint,
} from "@tsukaima/contracts";

export type CrossPlaneGateDecision =
	| { readonly allowed: true; readonly geomHash: string }
	| {
			readonly allowed: false;
			readonly code:
				| "ERR_MULTI_WINDOWS_FORBIDDEN"
				| "ERR_HOST_FOCUS_MISMATCH"
				| "ERR_HOST_MODAL_OCCLUDED"
				| "ERR_LXC_CONTAINER_FROZEN"
				| "ERR_GUEST_FOCUS_DENIED"
				| "ERR_STALE_GEOMETRY";
			readonly detail: string;
	  };

/**
 * Dual-plane admission gate enforcing host+guest focus agreement,
 * modal occlusion witness, LXC freezer THAWED state, fail-closed
 * multi_windows rejection, and GeometryStamp hash freshness.
 */
export function evaluateCrossPlaneGate(input: CrossPlaneGateInput): CrossPlaneGateDecision {
	if (input.inRealtimeCanvas && input.geometry.multiWindowsEnabled) {
		return {
			allowed: false,
			code: "ERR_MULTI_WINDOWS_FORBIDDEN",
			detail: "persist.waydroid.multi_windows=true is forbidden in realtime_canvas",
		};
	}

	if (!input.hostFocusIsGuest) {
		return {
			allowed: false,
			code: "ERR_HOST_FOCUS_MISMATCH",
			detail: "Host compositor active window is not the bound guest surface",
		};
	}

	if (input.hostModalOccluded) {
		return {
			allowed: false,
			code: "ERR_HOST_MODAL_OCCLUDED",
			detail: "Host modal/notification overlay is occluding the bound guest surface",
		};
	}

	if (input.freezerState !== "THAWED") {
		return {
			allowed: false,
			code: "ERR_LXC_CONTAINER_FROZEN",
			detail: `Guest LXC freezer is ${input.freezerState}; input dispatch blocked`,
		};
	}

	if (!input.guestFocusInAllowlist) {
		return {
			allowed: false,
			code: "ERR_GUEST_FOCUS_DENIED",
			detail: "Guest active window is outside the permitted surface allowlist",
		};
	}

	const computedHash = computeGeometryHash({
		captureRect: input.geometry.captureRect,
		displayId: input.geometry.displayId,
		guestHeight: input.geometry.guestHeight,
		guestWidth: input.geometry.guestWidth,
		multiWindowsEnabled: input.geometry.multiWindowsEnabled,
		rotation: input.geometry.rotation,
		scaleFactor: input.geometry.scaleFactor,
	});

	if (computedHash !== input.geometry.geomHash || computedHash !== input.expectedGeomHash) {
		return {
			allowed: false,
			code: "ERR_STALE_GEOMETRY",
			detail: `Geometry hash drift (expected ${input.expectedGeomHash}, computed ${computedHash})`,
		};
	}

	return { allowed: true, geomHash: computedHash };
}

/**
 * Maps capture-frame normalized `[0, 1]^2` coordinates into post-rotation
 * guest display buffer pixels (`0..guestWidth-1`, `0..guestHeight-1`).
 */
export function mapNormalizedToGuestPixels(
	xNorm: number,
	yNorm: number,
	geometry: GeometryStamp,
): { readonly xPx: number; readonly yPx: number } {
	const rot = rotateNormalizedPoint(xNorm, yNorm, geometry.rotation);
	return {
		xPx: Math.round(rot.x * Math.max(0, geometry.guestWidth - 1)),
		yPx: Math.round(rot.y * Math.max(0, geometry.guestHeight - 1)),
	};
}

export function mapGuestPixelsToNormalized(
	xPx: number,
	yPx: number,
	geometry: GeometryStamp,
): { readonly xNorm: number; readonly yNorm: number } {
	const xRot = geometry.guestWidth > 1 ? clampUnitInterval(xPx / (geometry.guestWidth - 1)) : 0;
	const yRot = geometry.guestHeight > 1 ? clampUnitInterval(yPx / (geometry.guestHeight - 1)) : 0;
	const pt = unrotateNormalizedPoint(xRot, yRot, geometry.rotation);
	return { xNorm: pt.x, yNorm: pt.y };
}
