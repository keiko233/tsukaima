import {
	DEVICE_PATH_DEFAULT_SEGMENT_MS,
	DEVICE_PATH_MAX_HOLD_MS,
	DEVICE_PATH_MAX_SEGMENT_MS,
	DEVICE_PATH_MAX_STEPS,
	DEVICE_PATH_MAX_TOTAL_MS,
	DEVICE_PATH_MAX_WAYPOINTS,
	DEVICE_PATH_MIN_SEGMENT_MS,
	DEVICE_PATH_MIN_STEPS,
	DEVICE_PATH_MIN_STEP_MS,
	DEVICE_PATH_MIN_WAYPOINTS,
	normalizedToPixel,
	type DeviceActionStep,
	type DeviceResolution,
} from "@tsukaima/contracts";

export interface PointerPathWaypoint {
	readonly holdMs: number;
	readonly x: number;
	readonly y: number;
}

export interface PointerPathSegmentTiming {
	readonly stepMs: number;
	readonly steps: number;
}

export interface PointerPathPlan {
	readonly segment: PointerPathSegmentTiming;
	readonly totalMs: number;
	readonly waypoints: readonly PointerPathWaypoint[];
}

export interface PointerPathIo {
	readonly moveTo: (point: { readonly x: number; readonly y: number }) => Promise<void>;
	readonly press: () => Promise<void>;
	readonly release: () => Promise<void>;
	readonly sleep: (ms: number) => Promise<unknown>;
}

type PointerOrTouchStep = Extract<DeviceActionStep, { kind: "pointer" | "touch" }>;

function clampInt(value: number, min: number, max: number): number {
	return Math.min(max, Math.max(min, Math.trunc(value)));
}

export function planPathSegmentTiming(segmentMs: number): PointerPathSegmentTiming {
	const clampedMs = clampInt(segmentMs, DEVICE_PATH_MIN_SEGMENT_MS, DEVICE_PATH_MAX_SEGMENT_MS);
	const steps = clampInt(
		Math.max(DEVICE_PATH_MIN_STEPS, Math.ceil(clampedMs / 16)),
		DEVICE_PATH_MIN_STEPS,
		DEVICE_PATH_MAX_STEPS,
	);
	const stepMs = Math.max(
		DEVICE_PATH_MIN_STEP_MS,
		Math.min(clampedMs, Math.floor(clampedMs / steps)),
	);
	return { stepMs, steps };
}

export function planPointerPath(
	step: PointerOrTouchStep,
	resolution: DeviceResolution,
): PointerPathPlan {
	if (step.action !== "path") throw new Error("path_expected");
	const rawWaypoints = step.waypoints;
	if (
		rawWaypoints === undefined ||
		rawWaypoints.length < DEVICE_PATH_MIN_WAYPOINTS ||
		rawWaypoints.length > DEVICE_PATH_MAX_WAYPOINTS
	) {
		throw new Error(
			`path_requires_${DEVICE_PATH_MIN_WAYPOINTS}_to_${DEVICE_PATH_MAX_WAYPOINTS}_waypoints`,
		);
	}
	const segmentMs = clampInt(
		step.durationMs ?? DEVICE_PATH_DEFAULT_SEGMENT_MS,
		DEVICE_PATH_MIN_SEGMENT_MS,
		DEVICE_PATH_MAX_SEGMENT_MS,
	);
	const waypoints: PointerPathWaypoint[] = rawWaypoints.map((waypoint) => {
		const point = normalizedToPixel({ x: waypoint.x, y: waypoint.y }, resolution);
		return {
			holdMs: clampInt(waypoint.holdMs ?? 0, 0, DEVICE_PATH_MAX_HOLD_MS),
			x: point.x,
			y: point.y,
		};
	});
	const totalHoldMs = waypoints.reduce((sum, waypoint) => sum + waypoint.holdMs, 0);
	const totalMs = totalHoldMs + (waypoints.length - 1) * segmentMs;
	if (totalMs > DEVICE_PATH_MAX_TOTAL_MS) {
		throw new Error(`path_duration_exceeded:${totalMs}>${DEVICE_PATH_MAX_TOTAL_MS}`);
	}
	return { segment: planPathSegmentTiming(segmentMs), totalMs, waypoints };
}

export async function runPointerPath(plan: PointerPathPlan, io: PointerPathIo): Promise<void> {
	const first = plan.waypoints[0];
	if (first === undefined) return;
	await io.moveTo(first);
	await io.press();
	try {
		if (first.holdMs > 0) await io.sleep(first.holdMs);
		for (let index = 1; index < plan.waypoints.length; index += 1) {
			const from = plan.waypoints[index - 1];
			const to = plan.waypoints[index];
			if (from === undefined || to === undefined) {
				throw new Error("path_waypoint_missing");
			}
			for (let step = 1; step <= plan.segment.steps; step += 1) {
				const progress = step / plan.segment.steps;
				await io.moveTo({
					x: Math.round(from.x + (to.x - from.x) * progress),
					y: Math.round(from.y + (to.y - from.y) * progress),
				});
				await io.sleep(plan.segment.stepMs);
			}
			if (to.holdMs > 0) await io.sleep(to.holdMs);
		}
	} finally {
		await io.release();
	}
}
