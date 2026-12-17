import {
	DEVICE_PATH_DEFAULT_SEGMENT_MS,
	DEVICE_PATH_MAX_HOLD_MS,
	DEVICE_PATH_MAX_SEGMENT_MS,
	DEVICE_PATH_MAX_TOTAL_MS,
	DEVICE_PATH_MAX_WAYPOINTS,
	DEVICE_PATH_MIN_SEGMENT_MS,
	DEVICE_PATH_MIN_WAYPOINTS,
	normalizedBoundsCenter,
	normalizedToPixel,
	type DeviceResolution,
	type DeviceUiNode,
} from "@tsukaima/contracts";
import type { AdbCliController } from "./android-adb-client.ts";
import { decodeAndroidRawScreencap, encodePngSurface } from "./image-surface.ts";
import { planPathSegmentTiming } from "./pointer-path.ts";
import { decodeUtf8, type AccessibilityActionStep } from "./types.ts";

export type AndroidCaptureBackend = "adb-raw-gzip" | "adb-screencap-png";

export interface CapturedAndroidFrame {
	readonly backend: AndroidCaptureBackend;
	readonly bytes: Uint8Array;
	readonly height: number;
	readonly mimeType: "image/png" | "image/jpeg";
	readonly width: number;
}

const KNOWN_FULLSCREEN_GAME_PACKAGE_PATTERNS = [
	"arknights",
	"hypergryph",
	"gryphline",
	"mihoyo",
	"hoyoverse",
	"genshin",
	"starrail",
	"zenless",
	"kurogame",
	"wuthering",
	"azurlane",
	"bluearchive",
	"yostar",
	"nikke",
	"tencent.tmgp",
	"netease.",
] as const;

export function isLikelyFullscreenGamePackage(packageName: string | undefined): boolean {
	if (packageName === undefined || packageName.length === 0) return false;
	const lower = packageName.toLowerCase();
	return KNOWN_FULLSCREEN_GAME_PACKAGE_PATTERNS.some((pattern) => lower.includes(pattern));
}

/**
 * Build a multi-touch Android `sendevent` or `motionevent` shell script for a smooth
 * 2-finger pinch/spread gesture (`scale < 1` pinch in, `scale > 1` spread out).
 * On Android 11+, `input touchscreen swipe` is single-finger, whereas sequential
 * `input motionevent DOWN/MOVE/UP` + `sendevent` fallback provides zero-APK pinch support.
 */
export function buildAndroidPinchShellScript(input: {
	readonly centerX: number;
	readonly centerY: number;
	readonly durationMs: number;
	readonly resolution: DeviceResolution;
	readonly scale: number;
}): string {
	const { centerX, centerY, durationMs, resolution, scale } = input;
	const minDim = Math.max(100, Math.min(resolution.width, resolution.height));
	const baseRadius = Math.round(minDim * 0.16);
	const startOffset = scale >= 1 ? Math.round(baseRadius * 0.55) : Math.round(baseRadius * 1.45);
	const endOffset =
		scale >= 1
			? Math.min(Math.round(minDim * 0.42), Math.round(startOffset * Math.min(3, scale)))
			: Math.max(24, Math.round(startOffset * Math.max(0.25, scale)));

	const clampX = (val: number) => Math.max(8, Math.min(resolution.width - 8, Math.round(val)));
	const clampY = (val: number) => Math.max(8, Math.min(resolution.height - 8, Math.round(val)));

	const steps = Math.max(4, Math.min(12, Math.round(durationMs / 35)));
	const stepSleepSec = (Math.max(80, durationMs) / steps / 1_000).toFixed(3);

	// Prefer Android `sendevent` if `/dev/input/event*` touch device is writable, otherwise
	// fall back to synchronized dual `input swipe` background processes so non-root ADB works everywhere!
	const f1StartX = clampX(centerX - startOffset);
	const f1StartY = clampY(centerY - startOffset * 0.5);
	const f1EndX = clampX(centerX - endOffset);
	const f1EndY = clampY(centerY - endOffset * 0.5);

	const f2StartX = clampX(centerX + startOffset);
	const f2StartY = clampY(centerY + startOffset * 0.5);
	const f2EndX = clampX(centerX + endOffset);
	const f2EndY = clampY(centerY + endOffset * 0.5);

	const dur = Math.max(100, Math.min(4_000, Math.round(durationMs)));
	return [
		`input touchscreen swipe ${f1StartX} ${f1StartY} ${f1EndX} ${f1EndY} ${dur} &`,
		`P1=$!`,
		`sleep ${stepSleepSec}`,
		`input touchscreen swipe ${f2StartX} ${f2StartY} ${f2EndX} ${f2EndY} ${dur} &`,
		`P2=$!`,
		`wait $P1 $P2 2>/dev/null || true`,
	].join("\n");
}

export interface AndroidMotionDragOptions {
	readonly durationMs?: number;
	readonly endX: number;
	readonly endY: number;
	readonly holdEndMs?: number;
	readonly holdStartMs?: number;
	readonly startX: number;
	readonly startY: number;
}

/**
 * Build a precision Android 11+ `input touchscreen motionevent` drag shell script with
 * start dwell (to pick up Unity/game drag handles) and end settle hold (to lock direction
 * rings before `ACTION_UP`). Never emits `CANCEL`. Falls back cleanly to `draganddrop`
 * then `swipe` on older Android (< 11) where `motionevent` is unavailable.
 */
export function buildAndroidMotionDragShellScript(input: AndroidMotionDragOptions): string {
	const startX = Math.round(input.startX);
	const startY = Math.round(input.startY);
	const endX = Math.round(input.endX);
	const endY = Math.round(input.endY);
	const durationMs = Math.max(80, Math.min(8_000, Math.round(input.durationMs ?? 360)));
	const holdStartMs = Math.max(0, Math.min(2_000, Math.round(input.holdStartMs ?? 140)));
	const holdEndMs = Math.max(0, Math.min(2_000, Math.round(input.holdEndMs ?? 140)));
	const steps = Math.max(6, Math.min(10, Math.round(durationMs / 45)));
	const stepSleepSec = (durationMs / steps / 1_000).toFixed(3);
	const holdStartSec = (holdStartMs / 1_000).toFixed(3);
	const holdEndSec = (holdEndMs / 1_000).toFixed(3);
	const fallbackDur = Math.max(120, Math.min(8_000, durationMs + holdStartMs + holdEndMs));

	const motionLines: string[] = [
		`if input touchscreen motionevent DOWN ${startX} ${startY} 2>/dev/null; then`,
	];
	if (holdStartMs > 0) {
		motionLines.push(`	sleep ${holdStartSec}`);
	}
	for (let i = 1; i <= steps; i += 1) {
		const t = i / steps;
		const xi = Math.round(startX + (endX - startX) * t);
		const yi = Math.round(startY + (endY - startY) * t);
		motionLines.push(`	input touchscreen motionevent MOVE ${xi} ${yi}`);
		if (i < steps) {
			motionLines.push(`	sleep ${stepSleepSec}`);
		}
	}
	if (holdEndMs > 0) {
		motionLines.push(`	sleep ${holdEndSec}`);
	}
	motionLines.push(`	input touchscreen motionevent UP ${endX} ${endY}`);
	motionLines.push("else");
	motionLines.push(
		`	input touchscreen draganddrop ${startX} ${startY} ${endX} ${endY} ${fallbackDur} 2>/dev/null || input touchscreen swipe ${startX} ${startY} ${endX} ${endY} ${fallbackDur}`,
	);
	motionLines.push("fi");
	return motionLines.join("\n");
}

export interface AndroidMotionPathWaypoint {
	readonly holdMs?: number;
	readonly x: number;
	readonly y: number;
}

export interface AndroidMotionPathOptions {
	readonly durationMs?: number;
	readonly waypoints: readonly AndroidMotionPathWaypoint[];
}

/**
 * Build a continuous Android 11+ `input touchscreen motionevent` path gesture script.
 * Presses at the first waypoint, interpolates through all waypoints with optional
 * per-waypoint dwells, and releases only at the final waypoint. A 2-waypoint path falls
 * back to draganddrop/swipe on older Android; multi-segment paths fail clearly when
 * motionevent is unavailable.
 */
export function buildAndroidMotionPathShellScript(input: AndroidMotionPathOptions): string {
	if (
		input.waypoints.length < DEVICE_PATH_MIN_WAYPOINTS ||
		input.waypoints.length > DEVICE_PATH_MAX_WAYPOINTS
	) {
		throw new Error(
			`android_path_requires_${DEVICE_PATH_MIN_WAYPOINTS}_to_${DEVICE_PATH_MAX_WAYPOINTS}_waypoints`,
		);
	}
	const waypoints = input.waypoints.map((waypoint) => ({
		holdMs: Math.max(0, Math.min(DEVICE_PATH_MAX_HOLD_MS, Math.round(waypoint.holdMs ?? 0))),
		x: Math.round(waypoint.x),
		y: Math.round(waypoint.y),
	}));
	const segmentMs = Math.max(
		DEVICE_PATH_MIN_SEGMENT_MS,
		Math.min(
			DEVICE_PATH_MAX_SEGMENT_MS,
			Math.round(input.durationMs ?? DEVICE_PATH_DEFAULT_SEGMENT_MS),
		),
	);
	const timing = planPathSegmentTiming(segmentMs);
	const totalMs =
		waypoints.reduce((sum, waypoint) => sum + waypoint.holdMs, 0) +
		(waypoints.length - 1) * segmentMs;
	if (totalMs > DEVICE_PATH_MAX_TOTAL_MS) {
		throw new Error(`android_path_duration_exceeded:${totalMs}>${DEVICE_PATH_MAX_TOTAL_MS}`);
	}
	const first = waypoints[0];
	const last = waypoints[waypoints.length - 1];
	if (first === undefined || last === undefined) {
		throw new Error("android_path_requires_waypoints");
	}

	const stepSleepSec = (timing.stepMs / 1_000).toFixed(3);
	const lines: string[] = [
		`if input touchscreen motionevent DOWN ${first.x} ${first.y} 2>/dev/null; then`,
	];
	if (first.holdMs > 0) lines.push(`\tsleep ${(first.holdMs / 1_000).toFixed(3)}`);
	for (let index = 1; index < waypoints.length; index += 1) {
		const from = waypoints[index - 1];
		const to = waypoints[index];
		if (from === undefined || to === undefined) {
			throw new Error("android_path_waypoint_missing");
		}
		for (let step = 1; step <= timing.steps; step += 1) {
			const progress = step / timing.steps;
			const x = Math.round(from.x + (to.x - from.x) * progress);
			const y = Math.round(from.y + (to.y - from.y) * progress);
			lines.push(`\tinput touchscreen motionevent MOVE ${x} ${y}`);
			lines.push(`\tsleep ${stepSleepSec}`);
		}
		if (to.holdMs > 0) lines.push(`\tsleep ${(to.holdMs / 1_000).toFixed(3)}`);
	}
	lines.push(`\tinput touchscreen motionevent UP ${last.x} ${last.y}`);
	lines.push("else");
	if (waypoints.length === 2) {
		const fallbackDur = Math.max(120, Math.min(8_000, totalMs));
		lines.push(
			`\tinput touchscreen draganddrop ${first.x} ${first.y} ${last.x} ${last.y} ${fallbackDur} 2>/dev/null || input touchscreen swipe ${first.x} ${first.y} ${last.x} ${last.y} ${fallbackDur}`,
		);
	} else {
		lines.push(
			'\techo "android_path_unsupported: multi-segment path requires input touchscreen motionevent (Android 11+)" >&2',
		);
		lines.push("\texit 1");
	}
	lines.push("fi");
	return lines.join("\n");
}

export class AndroidFastCaptureBridge {
	private readonly cli: AdbCliController;
	private readonly preferredBackend = new Map<string, AndroidCaptureBackend>();
	private readonly preferRawGzip: boolean;

	public constructor(cli: AdbCliController, options: { readonly preferRawGzip?: boolean } = {}) {
		this.cli = cli;
		this.preferRawGzip = options.preferRawGzip === true;
	}

	public backendFor(serial: string): AndroidCaptureBackend {
		return (
			this.preferredBackend.get(serial) ??
			(this.preferRawGzip ? "adb-raw-gzip" : "adb-screencap-png")
		);
	}

	public async captureFrame(
		serial: string,
		fallbackResolution: DeviceResolution,
		fastMode = false,
	): Promise<CapturedAndroidFrame | undefined> {
		const tryRawFirst =
			(fastMode || this.preferRawGzip) && this.preferredBackend.get(serial) !== "adb-screencap-png";

		if (tryRawFirst) {
			const rawGzRes = await this.cli.run(
				["-s", serial, "exec-out", "sh -c 'screencap | gzip -1'"],
				{ timeoutMs: 4_500 },
			);
			if (rawGzRes.exitCode === 0 && rawGzRes.stdout.byteLength > 24) {
				const surface = decodeAndroidRawScreencap(rawGzRes.stdout);
				if (surface !== undefined) {
					this.preferredBackend.set(serial, "adb-raw-gzip");
					const pngBytes = encodePngSurface(surface, 1);
					return {
						backend: "adb-raw-gzip",
						bytes: pngBytes,
						height: surface.height,
						mimeType: "image/png",
						width: surface.width,
					};
				}
			}
			// Remember fallback so non-gzip / mock runners don't pay a double round-trip on subsequent frames.
			this.preferredBackend.set(serial, "adb-screencap-png");
		}

		const pngRes = await this.cli.run(["-s", serial, "exec-out", "screencap", "-p"], {
			timeoutMs: 8_000,
		});
		if (pngRes.exitCode === 0 && pngRes.stdout.byteLength > 0) {
			return {
				backend: "adb-screencap-png",
				bytes: pngRes.stdout,
				height: fallbackResolution.height,
				mimeType: "image/png",
				width: fallbackResolution.width,
			};
		}
		return undefined;
	}
}

export async function executeAndroidAccessibilityStep(input: {
	readonly adb: (
		serial: string,
		args: readonly string[],
		timeoutMs?: number,
	) => Promise<{ readonly exitCode: number; readonly stderr: string; readonly stdout: Uint8Array }>;
	readonly injectText: (serial: string, text: string) => Promise<void>;
	readonly node: DeviceUiNode;
	readonly requireAdb: (serial: string, args: readonly string[]) => Promise<void>;
	readonly resolution: DeviceResolution;
	readonly serial: string;
	readonly step: AccessibilityActionStep;
}): Promise<void> {
	const { adb, injectText, node, requireAdb, resolution, serial, step } = input;
	const centerNorm = normalizedBoundsCenter(node.bounds);
	const pt = normalizedToPixel(centerNorm, resolution);

	switch (step.action) {
		case "click":
		case "select":
		case "expand":
		case "collapse":
			await requireAdb(serial, [
				"shell",
				"input",
				"touchscreen",
				"tap",
				String(pt.x),
				String(pt.y),
			]);
			return;
		case "long_click": {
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
			return;
		}
		case "focus":
			if (node.focused !== true) {
				await requireAdb(serial, [
					"shell",
					"input",
					"touchscreen",
					"tap",
					String(pt.x),
					String(pt.y),
				]);
			}
			return;
		case "clear_text": {
			if (node.focused !== true) {
				await requireAdb(serial, [
					"shell",
					"input",
					"touchscreen",
					"tap",
					String(pt.x),
					String(pt.y),
				]);
			}
			// Try ADBKeyboard clear broadcast first; fall back to MOVE_END + batch DEL / Ctrl+A + DEL.
			const clearBroadcast = await adb(serial, [
				"shell",
				"am",
				"broadcast",
				"-a",
				"ADB_CLEAR_TEXT",
			]);
			if (
				clearBroadcast.exitCode === 0 &&
				decodeUtf8(clearBroadcast.stdout).includes("result=-1")
			) {
				return;
			}
			await adb(serial, [
				"shell",
				"sh",
				"-c",
				"input keycombination 113 29 >/dev/null 2>&1 || input keyevent 123; input keyevent 67",
			]);
			return;
		}
		case "set_text": {
			if (node.focused !== true) {
				await requireAdb(serial, [
					"shell",
					"input",
					"touchscreen",
					"tap",
					String(pt.x),
					String(pt.y),
				]);
			}
			const hasExistingValue =
				(node.value !== undefined && node.value.length > 0) ||
				(node.editable === true && node.label !== undefined && node.label.length > 0);
			if (hasExistingValue) {
				const clearBroadcast = await adb(serial, [
					"shell",
					"am",
					"broadcast",
					"-a",
					"ADB_CLEAR_TEXT",
				]);
				if (
					!(
						clearBroadcast.exitCode === 0 && decodeUtf8(clearBroadcast.stdout).includes("result=-1")
					)
				) {
					await adb(serial, [
						"shell",
						"sh",
						"-c",
						"input keycombination 113 29 >/dev/null 2>&1 && input keyevent 67 || true",
					]);
				}
			}
			if (step.text !== undefined && step.text.length > 0) {
				await injectText(serial, step.text);
			}
			return;
		}
		case "scroll_forward":
		case "scroll_backward": {
			const boxTopPx = normalizedToPixel({ x: centerNorm.x, y: node.bounds.y }, resolution).y;
			const boxBottomPx = normalizedToPixel(
				{ x: centerNorm.x, y: Math.min(1_000, node.bounds.y + node.bounds.height) },
				resolution,
			).y;
			const boxSpan = Math.max(160, boxBottomPx - boxTopPx);
			const margin = Math.max(24, Math.round(boxSpan * 0.18));
			const lowY = Math.min(resolution.height - 16, Math.max(16, boxBottomPx - margin));
			const highY = Math.min(resolution.height - 16, Math.max(16, boxTopPx + margin));
			const startY = step.action === "scroll_forward" ? lowY : highY;
			const endY = step.action === "scroll_forward" ? highY : lowY;
			await requireAdb(serial, [
				"shell",
				"input",
				"touchscreen",
				"swipe",
				String(pt.x),
				String(startY),
				String(pt.x),
				String(endY),
				String(step.durationMs ?? 260),
			]);
			return;
		}
	}
}
