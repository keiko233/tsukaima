import {
	normalizedToPixel,
	type DeviceActionStep,
	type DeviceResolution,
} from "@tsukaima/contracts";
import {
	buildAndroidMotionDragShellScript,
	buildAndroidMotionPathShellScript,
	buildAndroidPinchShellScript,
} from "./android-fast-bridge.ts";

export type PointerOrTouchStep = Extract<DeviceActionStep, { kind: "pointer" | "touch" }>;

export type RequireAdbFn = (
	serial: string,
	args: readonly string[],
	timeoutMs?: number,
) => Promise<void>;

export async function executeAndroidTouchViaAdbCli(input: {
	readonly heldPx: Map<string, { readonly x: number; readonly y: number }>;
	readonly requireAdb: RequireAdbFn;
	readonly resolution: DeviceResolution;
	readonly serial: string;
	readonly step: PointerOrTouchStep;
}): Promise<void> {
	const { heldPx, requireAdb, resolution, serial, step } = input;
	const pt = normalizedToPixel({ x: step.x ?? 500, y: step.y ?? 500 }, resolution);

	if (step.action === "down") {
		await requireAdb(serial, [
			"shell",
			"input",
			"touchscreen",
			"motionevent",
			"DOWN",
			String(pt.x),
			String(pt.y),
		]);
		heldPx.set(serial, pt);
		return;
	}
	if (step.action === "move") {
		const held = heldPx.get(serial);
		if (held === undefined) return;
		const durationMs = step.durationMs ?? 0;
		if (durationMs > 25) {
			const steps = Math.min(8, Math.max(2, Math.round(durationMs / 32)));
			const delayMs = Math.max(1, Math.round(durationMs / steps));
			for (let i = 1; i <= steps; i += 1) {
				const x = Math.round(held.x + ((pt.x - held.x) * i) / steps);
				const y = Math.round(held.y + ((pt.y - held.y) * i) / steps);
				await requireAdb(serial, [
					"shell",
					"input",
					"touchscreen",
					"motionevent",
					"MOVE",
					String(x),
					String(y),
				]);
				if (i < steps) await Bun.sleep(delayMs);
			}
		} else {
			await requireAdb(serial, [
				"shell",
				"input",
				"touchscreen",
				"motionevent",
				"MOVE",
				String(pt.x),
				String(pt.y),
			]);
		}
		heldPx.set(serial, pt);
		return;
	}
	if (step.action === "up") {
		await requireAdb(serial, [
			"shell",
			"input",
			"touchscreen",
			"motionevent",
			"UP",
			String(pt.x),
			String(pt.y),
		]);
		heldPx.delete(serial);
		return;
	}

	heldPx.delete(serial);
	if (step.action === "tap" || step.action === "click") {
		await requireAdb(serial, ["shell", "input", "touchscreen", "tap", String(pt.x), String(pt.y)]);
	} else if (step.action === "double_click") {
		await requireAdb(serial, ["shell", "input", "touchscreen", "tap", String(pt.x), String(pt.y)]);
		await Bun.sleep(60);
		await requireAdb(serial, ["shell", "input", "touchscreen", "tap", String(pt.x), String(pt.y)]);
	} else if (step.action === "long_press" || step.action === "right_click") {
		const hold = step.durationMs ?? 650;
		await requireAdb(serial, [
			"shell",
			"input",
			"touchscreen",
			"swipe",
			String(pt.x),
			String(pt.y),
			String(pt.x),
			String(pt.y),
			String(hold),
		]);
	} else if (step.action === "swipe") {
		const end = normalizedToPixel(
			{ x: step.toX ?? step.x ?? 500, y: step.toY ?? step.y ?? 500 },
			resolution,
		);
		if (step.holdStartMs !== undefined || step.holdEndMs !== undefined) {
			const swipeDurationMs = step.durationMs ?? 280;
			const swipeScript = buildAndroidMotionDragShellScript({
				durationMs: swipeDurationMs,
				endX: end.x,
				endY: end.y,
				holdEndMs: step.holdEndMs ?? 0,
				holdStartMs: step.holdStartMs ?? 0,
				startX: pt.x,
				startY: pt.y,
			});
			await requireAdb(
				serial,
				["shell", "sh", "-c", swipeScript],
				Math.max(5_000, swipeDurationMs + 3_000),
			);
		} else {
			await requireAdb(serial, [
				"shell",
				"input",
				"touchscreen",
				"swipe",
				String(pt.x),
				String(pt.y),
				String(end.x),
				String(end.y),
				String(step.durationMs ?? 280),
			]);
		}
	} else if (step.action === "drag") {
		const end = normalizedToPixel(
			{ x: step.toX ?? step.x ?? 500, y: step.toY ?? step.y ?? 500 },
			resolution,
		);
		const dragDurationMs = step.durationMs ?? 360;
		const dragScript = buildAndroidMotionDragShellScript({
			durationMs: dragDurationMs,
			endX: end.x,
			endY: end.y,
			...(step.holdStartMs === undefined ? {} : { holdStartMs: step.holdStartMs }),
			...(step.holdEndMs === undefined ? {} : { holdEndMs: step.holdEndMs }),
			startX: pt.x,
			startY: pt.y,
		});
		await requireAdb(
			serial,
			["shell", "sh", "-c", dragScript],
			Math.max(5_000, dragDurationMs + 3_000),
		);
	} else if (step.action === "path") {
		const waypoints = step.waypoints;
		if (waypoints === undefined) throw new Error("android_path_requires_waypoints");
		const motionWaypoints = waypoints.map((waypoint) => {
			const point = normalizedToPixel({ x: waypoint.x, y: waypoint.y }, resolution);
			return {
				...(waypoint.holdMs === undefined ? {} : { holdMs: waypoint.holdMs }),
				x: point.x,
				y: point.y,
			};
		});
		const pathDurationMs = step.durationMs ?? 180;
		const pathScript = buildAndroidMotionPathShellScript({
			durationMs: pathDurationMs,
			waypoints: motionWaypoints,
		});
		const pathTimeoutMs = Math.max(
			5_000,
			Math.min(30_000, motionWaypoints.length * pathDurationMs + 5_000),
		);
		await requireAdb(serial, ["shell", "sh", "-c", pathScript], pathTimeoutMs);
	} else if (step.kind === "touch" && step.action === "pinch") {
		const pinchScript = buildAndroidPinchShellScript({
			centerX: pt.x,
			centerY: pt.y,
			durationMs: step.durationMs ?? 320,
			resolution,
			scale: step.scale ?? 0.6,
		});
		await requireAdb(serial, ["shell", "sh", "-c", pinchScript]);
	} else if (step.kind === "pointer" && step.action === "scroll") {
		const deltaPx = Math.round(((step.deltaY ?? 240) / 1_000) * resolution.height);
		const endY = Math.max(16, Math.min(resolution.height - 16, pt.y - deltaPx));
		await requireAdb(serial, [
			"shell",
			"input",
			"swipe",
			String(pt.x),
			String(pt.y),
			String(pt.x),
			String(endY),
			"220",
		]);
	}
}
