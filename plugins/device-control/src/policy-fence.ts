import {
	DEVICE_PATH_DEFAULT_SEGMENT_MS,
	DEVICE_PATH_MAX_HOLD_MS,
	DEVICE_PATH_MAX_SEGMENT_MS,
	DEVICE_PATH_MAX_TOTAL_MS,
	DEVICE_PATH_MAX_WAYPOINTS,
	DEVICE_PATH_MIN_SEGMENT_MS,
	DEVICE_PATH_MIN_WAYPOINTS,
	type DeviceActionStep,
	type DeviceActiveApp,
	type DeviceTargetDescriptor,
} from "@tsukaima/contracts";
import type { ToolInvocationContext } from "@tsukaima/sdk";
import type { DeviceControlConfig } from "./config.ts";

export type PolicyFenceDecision =
	| { readonly allowed: true }
	| {
			readonly allowed: false;
			readonly detail?: string;
			readonly reason:
				| "admin_required"
				| "app_not_in_allowlist"
				| "blocked_sensitive_app"
				| "gesture_bounds_exceeded"
				| "human_input_yield_active"
				| "safety_decision_paused"
				| "surface_denied"
				| "taint_review_required";
	  };

function collectAppTokens(activeApp: DeviceActiveApp | undefined): readonly string[] {
	if (activeApp === undefined) return [];
	return [activeApp.appId, activeApp.packageName, activeApp.title, activeApp.windowId]
		.filter((item): item is string => typeof item === "string" && item.trim().length > 0)
		.map((item) => item.toLowerCase());
}

export function evaluateTargetAppFence(
	activeApp: DeviceActiveApp | undefined,
	config: DeviceControlConfig,
): PolicyFenceDecision {
	const tokens = collectAppTokens(activeApp);
	for (const pattern of config.blockedAppPatterns) {
		if (tokens.some((token) => token.includes(pattern))) {
			return {
				allowed: false,
				detail: pattern,
				reason: "blocked_sensitive_app",
			};
		}
	}
	if (config.defaultAllowedApps.length > 0) {
		if (tokens.length === 0) {
			return {
				allowed: false,
				detail: "active_app_unknown",
				reason: "app_not_in_allowlist",
			};
		}
		const matched = config.defaultAllowedApps.some((pattern) =>
			tokens.some((token) => token.includes(pattern)),
		);
		if (!matched) {
			return {
				allowed: false,
				detail: tokens.join(" | "),
				reason: "app_not_in_allowlist",
			};
		}
	}
	return { allowed: true };
}

function evaluatePathGestureFence(step: DeviceActionStep): PolicyFenceDecision {
	if (step.kind !== "pointer" && step.kind !== "touch") return { allowed: true };
	if (step.action !== "path") return { allowed: true };
	const waypoints = step.waypoints;
	if (waypoints === undefined) {
		return {
			allowed: false,
			detail: "path_waypoints_required",
			reason: "gesture_bounds_exceeded",
		};
	}
	if (
		waypoints.length < DEVICE_PATH_MIN_WAYPOINTS ||
		waypoints.length > DEVICE_PATH_MAX_WAYPOINTS
	) {
		return {
			allowed: false,
			detail: "path_waypoints_out_of_range",
			reason: "gesture_bounds_exceeded",
		};
	}
	const rawSegmentMs = step.durationMs;
	if (
		rawSegmentMs !== undefined &&
		(rawSegmentMs < 0 || rawSegmentMs > DEVICE_PATH_MAX_SEGMENT_MS)
	) {
		return {
			allowed: false,
			detail: "path_segment_duration_out_of_range",
			reason: "gesture_bounds_exceeded",
		};
	}
	const segmentMs =
		rawSegmentMs === undefined
			? DEVICE_PATH_DEFAULT_SEGMENT_MS
			: Math.max(DEVICE_PATH_MIN_SEGMENT_MS, rawSegmentMs);
	let totalMs = (waypoints.length - 1) * segmentMs;
	for (const waypoint of waypoints) {
		if (waypoint.x < 0 || waypoint.x > 1_000 || waypoint.y < 0 || waypoint.y > 1_000) {
			return {
				allowed: false,
				detail: "path_coordinate_out_of_range",
				reason: "gesture_bounds_exceeded",
			};
		}
		const holdMs = waypoint.holdMs ?? 0;
		if (holdMs < 0 || holdMs > DEVICE_PATH_MAX_HOLD_MS) {
			return {
				allowed: false,
				detail: "path_hold_out_of_range",
				reason: "gesture_bounds_exceeded",
			};
		}
		totalMs += holdMs;
	}
	if (totalMs > DEVICE_PATH_MAX_TOTAL_MS) {
		return {
			allowed: false,
			detail: "path_total_duration_exceeded",
			reason: "gesture_bounds_exceeded",
		};
	}
	return { allowed: true };
}

export function evaluateStepIntentFence(
	steps: readonly DeviceActionStep[],
	config: DeviceControlConfig,
): PolicyFenceDecision {
	for (const step of steps) {
		const gestureFence = evaluatePathGestureFence(step);
		if (!gestureFence.allowed) return gestureFence;
		if (step.kind !== "system" || step.target === undefined) continue;
		const normalized = step.target.toLowerCase();
		for (const pattern of config.blockedAppPatterns) {
			if (normalized.includes(pattern)) {
				return {
					allowed: false,
					detail: pattern,
					reason: "blocked_sensitive_app",
				};
			}
		}
		if (
			step.action === "launch_app" &&
			config.defaultAllowedApps.length > 0 &&
			!config.defaultAllowedApps.some((pattern) => normalized.includes(pattern))
		) {
			return {
				allowed: false,
				detail: step.target,
				reason: "app_not_in_allowlist",
			};
		}
	}
	return { allowed: true };
}

export function evaluateHumanYieldFence(
	target: DeviceTargetDescriptor,
	nowMs = Date.now(),
): PolicyFenceDecision {
	if (target.humanYieldUntilMs !== undefined && target.humanYieldUntilMs > nowMs) {
		return {
			allowed: false,
			detail: `${target.humanYieldUntilMs - nowMs}ms`,
			reason: "human_input_yield_active",
		};
	}
	return { allowed: true };
}

export function evaluateCallerAuthorization(
	invocation: ToolInvocationContext,
	config: DeviceControlConfig,
	elevatedIntent: boolean,
): PolicyFenceDecision {
	if (invocation.chatKind === "workspace" || invocation.taskKind === "coding") {
		return { allowed: false, reason: "surface_denied" };
	}
	if (!config.adminOnlyAct) return { allowed: true };
	const isVerifiedAdmin = invocation.chatKind === "webui" || invocation.isAdmin === true;
	if (invocation.chatKind === "group" && !isVerifiedAdmin) {
		return { allowed: false, reason: "admin_required" };
	}
	if (invocation.chatKind === "goal" && elevatedIntent && !isVerifiedAdmin) {
		return { allowed: false, reason: "admin_required" };
	}
	if (
		elevatedIntent &&
		invocation.chatKind !== undefined &&
		invocation.chatKind !== "private" &&
		!isVerifiedAdmin
	) {
		return { allowed: false, reason: "admin_required" };
	}
	return { allowed: true };
}
