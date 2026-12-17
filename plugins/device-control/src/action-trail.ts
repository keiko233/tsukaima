import type { DeviceActionStep } from "@tsukaima/contracts";

export type SomActionTrailKind = "click" | "drag" | "swipe" | "path";

export interface SomActionTrailPoint {
	readonly x: number;
	readonly y: number;
}

export interface SomActionTrail {
	readonly kind: SomActionTrailKind;
	readonly points: readonly SomActionTrailPoint[];
}

export const ACTION_TRAIL_TTL_MS = 15_000;

function pointFrom(step: {
	readonly x?: number | undefined;
	readonly y?: number | undefined;
}): SomActionTrailPoint | undefined {
	if (step.x === undefined || step.y === undefined) return undefined;
	return { x: step.x, y: step.y };
}

export function extractActionTrail(steps: readonly DeviceActionStep[]): SomActionTrail | undefined {
	for (let index = steps.length - 1; index >= 0; index -= 1) {
		const step = steps[index];
		if (step === undefined || (step.kind !== "pointer" && step.kind !== "touch")) continue;

		if (step.action === "path") {
			const points = (step.waypoints ?? []).map((waypoint) => ({
				x: waypoint.x,
				y: waypoint.y,
			}));
			if (points.length > 0) return { kind: "path", points };
			continue;
		}
		if (step.action === "drag" || step.action === "swipe") {
			const points: SomActionTrailPoint[] = [];
			const start = pointFrom(step);
			if (start !== undefined) points.push(start);
			const end = pointFrom({ x: step.toX, y: step.toY });
			if (end !== undefined) points.push(end);
			if (points.length > 0) return { kind: step.action, points };
			continue;
		}
		if (
			step.action === "click" ||
			step.action === "tap" ||
			step.action === "double_click" ||
			step.action === "right_click" ||
			step.action === "long_press"
		) {
			const point = pointFrom(step);
			if (point !== undefined) return { kind: "click", points: [point] };
		}
	}
	return undefined;
}

interface ActionTrailEntry {
	readonly recordedAtMs: number;
	readonly trail: SomActionTrail;
}

export class ActionTrailStore {
	private readonly entries = new Map<string, ActionTrailEntry>();
	private readonly ttlMs: number;

	public constructor(ttlMs = ACTION_TRAIL_TTL_MS) {
		this.ttlMs = ttlMs;
	}

	public record(
		targetId: string,
		steps: readonly DeviceActionStep[],
		nowMs = Date.now(),
	): SomActionTrail | undefined {
		const trail = extractActionTrail(steps);
		if (trail === undefined) return undefined;
		this.entries.set(targetId, { recordedAtMs: nowMs, trail });
		return trail;
	}

	public peek(targetId: string, nowMs = Date.now()): SomActionTrail | undefined {
		const entry = this.entries.get(targetId);
		if (entry === undefined) return undefined;
		if (nowMs - entry.recordedAtMs > this.ttlMs) {
			this.entries.delete(targetId);
			return undefined;
		}
		return entry.trail;
	}

	public clear(targetId?: string): void {
		if (targetId === undefined) this.entries.clear();
		else this.entries.delete(targetId);
	}
}

export class ActionTrailGateway {
	private readonly actionTrails = new ActionTrailStore();

	public recordActionTrail(
		targetId: string,
		steps: readonly DeviceActionStep[],
	): SomActionTrail | undefined {
		return this.actionTrails.record(targetId, steps);
	}

	public consumeOrPeekActionTrail(targetId: string): SomActionTrail | undefined {
		return this.actionTrails.peek(targetId);
	}

	protected recordActActionTrail(
		targetId: string,
		steps: readonly DeviceActionStep[],
		ok: boolean,
		completedSteps: number,
	): void {
		if (ok) this.recordActionTrail(targetId, steps);
		else if (completedSteps > 0) {
			this.recordActionTrail(targetId, steps.slice(0, completedSteps));
		}
	}

	protected clearActionTrails(): void {
		this.actionTrails.clear();
	}
}
