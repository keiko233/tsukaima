import {
	type PlaneCapabilities,
	type SurfaceControlMode,
	isExecHardGatedMode,
	resolvePlaneBindingStatus,
} from "@tsukaima/contracts";

/**
 * Capability handles accepted by the zero-hardcoding exec gate.
 * The gate never inspects raw shell command strings, application names,
 * or natural-language objectives.
 */
export type ExecCapabilityHandle =
	| "shell.unprivileged"
	| "shell.host_control"
	| "input.synthetic_device"
	| "container.control_channel"
	| "adb.transport_socket";

export interface ExecModeGateRequest {
	readonly boundPlaneModes?: Readonly<Record<string, SurfaceControlMode>> | undefined;
	readonly capabilities: PlaneCapabilities;
	readonly effectiveMode: SurfaceControlMode;
	readonly planeId: string;
	readonly requestedCapabilityHandle: ExecCapabilityHandle;
}

export interface ExecModeGateDecision {
	readonly allowed: boolean;
	readonly code:
		| "ALLOWED"
		| "DENIED_CAPABILITY_PLANE_MISMATCH"
		| "DENIED_REALTIME_CANVAS"
		| "DENIED_BOUND_PLANE_REALTIME_CANVAS"
		| "DENIED_MISSING_BOUND_PLANE_MODES"
		| "DENIED_UNBOUND_WAYDROID_RESTRICTED"
		| "DENIED_MISSING_KERNEL_ISOLATION"
		| "DENIED_PRIVILEGED_INPUT_HANDLE";
	readonly planeId: string;
	readonly reason: string;
}

const PRIVILEGED_CONTROL_HANDLES: ReadonlySet<ExecCapabilityHandle> = new Set([
	"input.synthetic_device",
	"container.control_channel",
	"adb.transport_socket",
]);

/**
 * Pure capability-handle-only execution gate.
 *
 * Security invariants:
 * 1. Never inspects command text or application/game names.
 * 2. Verifies `capabilities.planeId === request.planeId` fail-closed.
 * 3. Hard-gates device_exec whenever this plane OR any bound peer plane is in
 *    `realtime_canvas`.
 * 4. Fails closed (`DENIED_UNBOUND_WAYDROID_RESTRICTED`) when Waydroid is
 *    detected on the host without PR 4 binding enabled, and fails closed
 *    (`DENIED_MISSING_BOUND_PLANE_MODES`) when bound without verified peer mode telemetry.
 * 5. Requires verified kernel/UID/nftables isolation before granting even
 *    unprivileged shell access when Waydroid is present.
 * 6. Never grants direct synthetic input, container control, or raw ADB socket
 *    handles to `device_exec`.
 */
export function evaluateExecModeGate(request: ExecModeGateRequest): ExecModeGateDecision {
	const { capabilities, effectiveMode, planeId, requestedCapabilityHandle } = request;

	if (!planeId || capabilities.planeId !== planeId) {
		return {
			allowed: false,
			code: "DENIED_CAPABILITY_PLANE_MISMATCH",
			planeId,
			reason: `Capabilities planeId (${capabilities.planeId}) does not match request planeId (${planeId})`,
		};
	}

	if (PRIVILEGED_CONTROL_HANDLES.has(requestedCapabilityHandle)) {
		return {
			allowed: false,
			code: "DENIED_PRIVILEGED_INPUT_HANDLE",
			planeId,
			reason: `Capability handle ${requestedCapabilityHandle} is physically isolated from device_exec`,
		};
	}

	if (isExecHardGatedMode(effectiveMode)) {
		return {
			allowed: false,
			code: "DENIED_REALTIME_CANVAS",
			planeId,
			reason: "device_exec is hard-gated while plane effectiveMode is realtime_canvas",
		};
	}

	const bindingStatus = resolvePlaneBindingStatus(capabilities);
	if (bindingStatus === "unbound_restricted") {
		return {
			allowed: false,
			code: "DENIED_UNBOUND_WAYDROID_RESTRICTED",
			planeId,
			reason: "Waydroid detected without active cross-plane binding; failing closed on device_exec",
		};
	}

	let verifiedPeerCount = 0;
	if (request.boundPlaneModes) {
		for (const [peerPlaneId, peerMode] of Object.entries(request.boundPlaneModes)) {
			if (peerPlaneId !== planeId) {
				verifiedPeerCount += 1;
			}
			if (isExecHardGatedMode(peerMode)) {
				return {
					allowed: false,
					code: "DENIED_BOUND_PLANE_REALTIME_CANVAS",
					planeId,
					reason: `Paired plane ${peerPlaneId} is in realtime_canvas; cross-plane device_exec is blocked`,
				};
			}
		}
	}

	if (bindingStatus === "bound" && verifiedPeerCount === 0) {
		return {
			allowed: false,
			code: "DENIED_MISSING_BOUND_PLANE_MODES",
			planeId,
			reason:
				"Bound Waydroid plane requires at least one verified peer mode entry in boundPlaneModes",
		};
	}

	if (capabilities.waydroidDetected) {
		if (!capabilities.hasKernelExecIsolation || !capabilities.hasNftablesWaydroidIsolation) {
			return {
				allowed: false,
				code: "DENIED_MISSING_KERNEL_ISOLATION",
				planeId,
				reason:
					"Kernel UID/netns and nftables waydroid0 isolation tables must be verified before allowing device_exec",
			};
		}
	}

	return {
		allowed: true,
		code: "ALLOWED",
		planeId,
		reason: `Capability handle ${requestedCapabilityHandle} permitted in ${effectiveMode}`,
	};
}
