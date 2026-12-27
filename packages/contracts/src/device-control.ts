import { z } from "zod";
import {
	CandidateElementSchema,
	OutputCoordinateFrameSchema,
	SafeMonotonicCounterSchema,
} from "./fast-path-contracts.ts";

export const DEVICE_CONTROL_TURN_CONTEXT_MAX_CHARS = 1_200;
export const DEVICE_EXEC_OUTPUT_MAX_CHARS = 32_000;

export const normalizedCoordSchema = z.number().min(0).max(1_000);

export const normalizedBoundsSchema = z.object({
	height: normalizedCoordSchema,
	width: normalizedCoordSchema,
	x: normalizedCoordSchema,
	y: normalizedCoordSchema,
});

export type NormalizedBounds = z.infer<typeof normalizedBoundsSchema>;

function clampNormalized(value: number): number {
	return Math.min(1_000, Math.max(0, Math.round(value * 10) / 10));
}

export function normalizedBoundsCenter(bounds: NormalizedBounds): {
	readonly x: number;
	readonly y: number;
} {
	return {
		x: clampNormalized(bounds.x + bounds.width / 2),
		y: clampNormalized(bounds.y + bounds.height / 2),
	};
}

export function normalizedToPixel(
	coord: { readonly x: number; readonly y: number },
	resolution: { readonly height: number; readonly width: number },
): { readonly x: number; readonly y: number } {
	return {
		x: Math.min(
			Math.max(0, Math.round((coord.x / 1_000) * resolution.width)),
			Math.max(0, resolution.width - 1),
		),
		y: Math.min(
			Math.max(0, Math.round((coord.y / 1_000) * resolution.height)),
			Math.max(0, resolution.height - 1),
		),
	};
}

export function pixelBoundsToNormalized(
	pixel: { readonly x1: number; readonly y1: number; readonly x2: number; readonly y2: number },
	resolution: { readonly height: number; readonly width: number },
): NormalizedBounds {
	const safeW = Math.max(1, resolution.width);
	const safeH = Math.max(1, resolution.height);
	const x = clampNormalized((Math.min(pixel.x1, pixel.x2) / safeW) * 1_000);
	const y = clampNormalized((Math.min(pixel.y1, pixel.y2) / safeH) * 1_000);
	const right = clampNormalized((Math.max(pixel.x1, pixel.x2) / safeW) * 1_000);
	const bottom = clampNormalized((Math.max(pixel.y1, pixel.y2) / safeH) * 1_000);
	return {
		height: clampNormalized(bottom - y),
		width: clampNormalized(right - x),
		x,
		y,
	};
}

export const DEVICE_CAPABILITIES = [
	"frame.capture",
	"video.stream",
	"ui.tree",
	"a11y",
	"pointer",
	"touch",
	"keyboard",
	"gamepad",
	"system",
	"shell",
	"action_policy",
	"autopilot",
	"fast_path.som",
	"fast_path.fence_v1",
] as const;

export const deviceCapabilitySchema = z.enum(DEVICE_CAPABILITIES);
export type DeviceCapability = z.infer<typeof deviceCapabilitySchema>;

export const DEVICE_A11Y_ACTIONS = [
	"click",
	"long_click",
	"focus",
	"set_text",
	"clear_text",
	"scroll_forward",
	"scroll_backward",
	"expand",
	"collapse",
	"select",
] as const;

export const deviceA11yActionSchema = z.enum(DEVICE_A11Y_ACTIONS);
export type DeviceA11yAction = z.infer<typeof deviceA11yActionSchema>;

export const deviceUiSelectorSchema = z.object({
	checked: z.boolean().optional(),
	editable: z.boolean().optional(),
	enabled: z.boolean().optional(),
	focused: z.boolean().optional(),
	index: z.number().int().min(0).max(250).optional(),
	interactive: z.boolean().optional(),
	labelContains: z.string().trim().min(1).max(256).optional(),
	resourceId: z.string().trim().min(1).max(256).optional(),
	role: z.string().trim().min(1).max(128).optional(),
	scrollable: z.boolean().optional(),
	selected: z.boolean().optional(),
	textContains: z.string().trim().min(1).max(256).optional(),
});
export type DeviceUiSelector = z.infer<typeof deviceUiSelectorSchema>;

export const DEVICE_PLATFORMS = ["linux", "windows", "macos", "android", "ios", "virtual"] as const;
export const devicePlatformSchema = z.enum(DEVICE_PLATFORMS);
export type DevicePlatform = z.infer<typeof devicePlatformSchema>;

export const deviceResolutionSchema = z.object({
	height: z.number().int().min(1).max(32_768),
	width: z.number().int().min(1).max(32_768),
});
export type DeviceResolution = z.infer<typeof deviceResolutionSchema>;

export const deviceActiveAppSchema = z.object({
	appId: z.string().trim().min(1).max(256).optional(),
	packageName: z.string().trim().min(1).max(256).optional(),
	pid: z.number().int().nonnegative().optional(),
	title: z.string().trim().min(1).max(512).optional(),
	windowId: z.string().trim().min(1).max(128).optional(),
});
export type DeviceActiveApp = z.infer<typeof deviceActiveAppSchema>;

export const deviceUiNodeSchema = z.object({
	actions: z.array(deviceA11yActionSchema).max(12).optional(),
	bounds: normalizedBoundsSchema,
	checkable: z.boolean().optional(),
	checked: z.boolean().optional(),
	contentDescription: z.string().max(512).optional(),
	depth: z.number().int().min(0).max(64).optional(),
	editable: z.boolean().optional(),
	enabled: z.boolean().optional(),
	focused: z.boolean().optional(),
	interactive: z.boolean(),
	label: z.string().max(512).optional(),
	packageName: z.string().max(256).optional(),
	password: z.boolean().optional(),
	ref: z.string().regex(/^#[0-9]+$/u, "UI node ref must match #<number>"),
	resourceId: z.string().max(256).optional(),
	role: z.string().trim().min(1).max(128),
	scrollable: z.boolean().optional(),
	selected: z.boolean().optional(),
	value: z.string().max(512).optional(),
});
export type DeviceUiNode = z.infer<typeof deviceUiNodeSchema>;

export function matchesDeviceUiSelector(node: DeviceUiNode, selector: DeviceUiSelector): boolean {
	if (selector.role !== undefined && node.role.toLowerCase() !== selector.role.toLowerCase()) {
		return false;
	}
	if (selector.resourceId !== undefined) {
		const rid = (node.resourceId ?? "").toLowerCase();
		if (!rid.includes(selector.resourceId.toLowerCase())) return false;
	}
	const query = selector.textContains ?? selector.labelContains;
	if (query !== undefined) {
		const needle = query.toLowerCase();
		const hay = [node.label, node.value, node.contentDescription, node.resourceId]
			.filter((part): part is string => typeof part === "string" && part.length > 0)
			.join(" ")
			.toLowerCase();
		if (!hay.includes(needle)) return false;
	}
	if (selector.interactive !== undefined && node.interactive !== selector.interactive) {
		return false;
	}
	if (selector.checked !== undefined && Boolean(node.checked) !== selector.checked) {
		return false;
	}
	if (selector.selected !== undefined && Boolean(node.selected) !== selector.selected) {
		return false;
	}
	if (selector.focused !== undefined && Boolean(node.focused) !== selector.focused) {
		return false;
	}
	if (selector.enabled !== undefined && (node.enabled !== false) !== selector.enabled) {
		return false;
	}
	if (selector.editable !== undefined && Boolean(node.editable) !== selector.editable) {
		return false;
	}
	if (selector.scrollable !== undefined && Boolean(node.scrollable) !== selector.scrollable) {
		return false;
	}
	return true;
}

export const deviceActionPolicyStateSchema = z.object({
	active: z.boolean(),
	backendUrl: z.string().max(512).optional(),
	executionId: z.string().trim().min(1).max(128).optional(),
	fps: z.number().min(0.5).max(60).optional(),
	framesProcessed: z.number().int().nonnegative().optional(),
	goal: z.string().max(1_024).optional(),
	goalId: z.string().trim().min(1).max(128).optional(),
	lastActionSummary: z.string().max(256).optional(),
	model: z.string().max(256).optional(),
	startedAtMs: z.number().int().nonnegative().optional(),
	statusReason: z.string().max(256).optional(),
});
export type DeviceActionPolicyState = z.infer<typeof deviceActionPolicyStateSchema>;
export const deviceAutopilotStateSchema = deviceActionPolicyStateSchema;
export type DeviceAutopilotState = DeviceActionPolicyState;

export const deviceTargetDescriptorSchema = z.object({
	activeApp: deviceActiveAppSchema.optional(),
	autopilot: deviceAutopilotStateSchema.optional(),
	capabilities: z.array(deviceCapabilitySchema).min(1).max(16),
	captureBackend: z.string().trim().min(1).max(64).optional(),
	humanYieldUntilMs: z.number().int().nonnegative().optional(),
	inputBackend: z.string().trim().min(1).max(64).optional(),
	label: z.string().trim().min(1).max(256),
	nodeId: z.string().trim().min(1).max(128).optional(),
	platform: devicePlatformSchema,
	resolution: deviceResolutionSchema,
	targetId: z.string().trim().min(1).max(128),
});
export type DeviceTargetDescriptor = z.infer<typeof deviceTargetDescriptorSchema>;

export const deviceCapturedFrameSchema = z.object({
	base64Data: z.string().min(1),
	height: z.number().int().min(1).max(32_768),
	mimeType: z.enum(["image/png", "image/jpeg", "image/webp"]),
	somAnnotated: z.boolean().optional(),
	width: z.number().int().min(1).max(32_768),
});
export type DeviceCapturedFrame = z.infer<typeof deviceCapturedFrameSchema>;

export const deviceObserveOptionsSchema = z.object({
	fastCapture: z.boolean().optional(),
	fastPathSom: z.boolean().optional(),
	includeFrame: z.boolean().default(true),
	includeUiTree: z.boolean().default(true),
	maxUiNodes: z.number().int().min(1).max(250).default(80),
	outputId: z.string().trim().min(1).max(64).optional(),
	privacyFailClosed: z.boolean().optional(),
	roi: normalizedBoundsSchema.optional(),
	somGrid: z.boolean().default(true),
	targetId: z.string().trim().min(1).max(128),
});
export type DeviceObserveOptions = z.infer<typeof deviceObserveOptionsSchema>;

export const deviceObservationResultSchema = z.object({
	activeApp: deviceActiveAppSchema.optional(),
	candidates: z.array(CandidateElementSchema).max(240).optional(),
	capturedAtMs: z.number().int().nonnegative(),
	captureBackend: z.string().trim().min(1).max(64).optional(),
	compactTree: z.string().max(32_000).optional(),
	frame: deviceCapturedFrameSchema.optional(),
	frameSeq: SafeMonotonicCounterSchema.optional(),
	frameUnavailableReason: z.string().max(512).optional(),
	inputBackend: z.string().trim().min(1).max(64).optional(),
	outputFrame: OutputCoordinateFrameSchema.optional(),
	privacyBlockedReason: z.string().max(128).optional(),
	privacyRedactedRegions: z.number().int().nonnegative().optional(),
	resolution: deviceResolutionSchema,
	somAnnotated: z.boolean().optional(),
	targetId: z.string().trim().min(1).max(128),
	uiNodes: z.array(deviceUiNodeSchema).max(250).optional(),
	uiTreeSkippedReason: z.string().max(256).optional(),
});
export type DeviceObservationResult = z.infer<typeof deviceObservationResultSchema>;

const targetRefSchema = z
	.string()
	.regex(/^#[0-9]+$/u)
	.optional();

export const DEVICE_PATH_MIN_WAYPOINTS = 2;
export const DEVICE_PATH_MAX_WAYPOINTS = 16;
export const DEVICE_PATH_DEFAULT_SEGMENT_MS = 180;
export const DEVICE_PATH_MIN_SEGMENT_MS = 20;
export const DEVICE_PATH_MAX_SEGMENT_MS = 2_000;
export const DEVICE_PATH_MAX_HOLD_MS = 2_000;
export const DEVICE_PATH_MAX_TOTAL_MS = 15_000;
export const DEVICE_PATH_MIN_STEPS = 16;
export const DEVICE_PATH_MAX_STEPS = 64;
export const DEVICE_PATH_MIN_STEP_MS = 8;

export const deviceActionWaypointSchema = z.object({
	holdMs: z.number().int().min(0).max(DEVICE_PATH_MAX_HOLD_MS).optional(),
	x: normalizedCoordSchema,
	y: normalizedCoordSchema,
});
export type DeviceActionWaypoint = z.infer<typeof deviceActionWaypointSchema>;

function clampPathSegmentMs(durationMs: number | undefined): number {
	if (durationMs === undefined) return DEVICE_PATH_DEFAULT_SEGMENT_MS;
	return Math.min(
		DEVICE_PATH_MAX_SEGMENT_MS,
		Math.max(DEVICE_PATH_MIN_SEGMENT_MS, Math.trunc(durationMs)),
	);
}

function validatePathActionStep(
	value: {
		readonly action: string;
		readonly durationMs?: number | undefined;
		readonly waypoints?: readonly DeviceActionWaypoint[] | undefined;
	},
	ctx: z.RefinementCtx,
): void {
	if (value.action !== "path") {
		if (value.waypoints !== undefined) {
			ctx.addIssue({
				code: "custom",
				message: "waypoints are only valid when action is 'path'",
				path: ["waypoints"],
			});
		}
		return;
	}
	if (value.waypoints === undefined) {
		ctx.addIssue({
			code: "custom",
			message: "action 'path' requires 2-16 waypoints",
			path: ["waypoints"],
		});
		return;
	}
	if (value.durationMs !== undefined && value.durationMs > DEVICE_PATH_MAX_SEGMENT_MS) {
		ctx.addIssue({
			code: "custom",
			message: `path durationMs is per segment and must not exceed ${DEVICE_PATH_MAX_SEGMENT_MS}ms`,
			path: ["durationMs"],
		});
	}
	const segmentMs = clampPathSegmentMs(value.durationMs);
	const totalMs =
		(value.waypoints.length - 1) * segmentMs +
		value.waypoints.reduce((sum, waypoint) => sum + (waypoint.holdMs ?? 0), 0);
	if (totalMs > DEVICE_PATH_MAX_TOTAL_MS) {
		ctx.addIssue({
			code: "custom",
			message: `path gesture total duration must not exceed ${DEVICE_PATH_MAX_TOTAL_MS}ms`,
			path: ["waypoints"],
		});
	}
}

export const deviceActionStepSchema = z.discriminatedUnion("kind", [
	z
		.object({
			action: z.enum([
				"move",
				"click",
				"double_click",
				"right_click",
				"down",
				"up",
				"drag",
				"path",
				"scroll",
			]),
			deltaY: z.number().min(-5_000).max(5_000).optional(),
			durationMs: z.number().int().min(0).max(10_000).optional(),
			holdEndMs: z.number().int().min(0).max(DEVICE_PATH_MAX_HOLD_MS).optional(),
			holdStartMs: z.number().int().min(0).max(DEVICE_PATH_MAX_HOLD_MS).optional(),
			kind: z.literal("pointer"),
			targetRef: targetRefSchema,
			toX: normalizedCoordSchema.optional(),
			toY: normalizedCoordSchema.optional(),
			waypoints: z
				.array(deviceActionWaypointSchema)
				.min(DEVICE_PATH_MIN_WAYPOINTS)
				.max(DEVICE_PATH_MAX_WAYPOINTS)
				.optional(),
			x: normalizedCoordSchema.optional(),
			y: normalizedCoordSchema.optional(),
		})
		.superRefine(validatePathActionStep),
	z
		.object({
			action: z.enum(["tap", "long_press", "down", "move", "up", "swipe", "pinch", "path"]),
			durationMs: z.number().int().min(0).max(10_000).optional(),
			holdEndMs: z.number().int().min(0).max(DEVICE_PATH_MAX_HOLD_MS).optional(),
			holdStartMs: z.number().int().min(0).max(DEVICE_PATH_MAX_HOLD_MS).optional(),
			kind: z.literal("touch"),
			scale: z.number().min(0.1).max(5).optional(),
			targetRef: targetRefSchema,
			toX: normalizedCoordSchema.optional(),
			toY: normalizedCoordSchema.optional(),
			waypoints: z
				.array(deviceActionWaypointSchema)
				.min(DEVICE_PATH_MIN_WAYPOINTS)
				.max(DEVICE_PATH_MAX_WAYPOINTS)
				.optional(),
			x: normalizedCoordSchema.optional(),
			y: normalizedCoordSchema.optional(),
		})
		.superRefine(validatePathActionStep),
	z.object({
		action: deviceA11yActionSchema,
		durationMs: z.number().int().min(0).max(10_000).optional(),
		kind: z.literal("a11y"),
		selector: deviceUiSelectorSchema.optional(),
		targetRef: targetRefSchema,
		text: z.string().max(4_096).optional(),
	}),
	z.object({
		action: z.enum(["press", "down", "up", "type_text", "hotkey"]),
		holdMs: z.number().int().min(0).max(10_000).optional(),
		key: z.string().trim().min(1).max(64).optional(),
		keys: z.array(z.string().trim().min(1).max(64)).min(1).max(8).optional(),
		kind: z.literal("keyboard"),
		text: z.string().max(4_096).optional(),
	}),
	z.object({
		buttons: z.array(z.string().trim().min(1).max(32)).max(16).optional(),
		holdMs: z.number().int().min(0).max(10_000).optional(),
		kind: z.literal("gamepad"),
		leftStick: z.object({ x: z.number().min(-1).max(1), y: z.number().min(-1).max(1) }).optional(),
		rightStick: z.object({ x: z.number().min(-1).max(1), y: z.number().min(-1).max(1) }).optional(),
		triggers: z
			.object({
				left: z.number().min(0).max(1).optional(),
				right: z.number().min(0).max(1).optional(),
			})
			.optional(),
	}),
	z.object({
		action: z.enum([
			"focus_window",
			"launch_app",
			"back",
			"home",
			"recents",
			"notifications",
			"quick_settings",
			"clipboard_set",
		]),
		kind: z.literal("system"),
		target: z.string().max(1_024).optional(),
	}),
	z.object({
		checked: z.boolean().optional(),
		enabled: z.boolean().optional(),
		focused: z.boolean().optional(),
		kind: z.literal("wait_ui"),
		negate: z.boolean().optional(),
		resourceId: z.string().trim().min(1).max(256).optional(),
		role: z.string().trim().min(1).max(128).optional(),
		textContains: z.string().trim().min(1).max(256).optional(),
		timeoutMs: z.number().int().min(50).max(30_000).default(3_000),
	}),
	z.object({
		checked: z.boolean().optional(),
		kind: z.literal("assert_text"),
		negate: z.boolean().optional(),
		resourceId: z.string().trim().min(1).max(256).optional(),
		role: z.string().trim().min(1).max(128).optional(),
		textContains: z.string().trim().min(1).max(256),
	}),
]);
export type DeviceActionStep = z.infer<typeof deviceActionStepSchema>;

export const deviceActRequestSchema = z.object({
	observeAfter: z.boolean().default(false),
	settleMs: z.number().int().min(0).max(5_000).default(120),
	steps: z.array(deviceActionStepSchema).min(1).max(32),
	targetId: z.string().trim().min(1).max(128),
	yieldOnHumanInput: z.boolean().default(true),
});
export type DeviceActRequest = z.infer<typeof deviceActRequestSchema>;

export const deviceActResultSchema = z.object({
	abortedReason: z.string().max(512).optional(),
	completedSteps: z.number().int().nonnegative(),
	observation: deviceObservationResultSchema.optional(),
	ok: z.boolean(),
	targetId: z.string().trim().min(1).max(128),
	totalSteps: z.number().int().min(1),
});
export type DeviceActResult = z.infer<typeof deviceActResultSchema>;

export const deviceExecEnvKeySchema = z
	.string()
	.regex(
		/^[A-Za-z_][A-Za-z0-9_]*$/u,
		"Environment variable names must match [A-Za-z_][A-Za-z0-9_]*",
	);

export const deviceExecRequestSchema = z.object({
	background: z.boolean().default(false),
	command: z.string().trim().min(1).max(16_384),
	cwd: z.string().trim().min(1).max(1_024).optional(),
	env: z.record(deviceExecEnvKeySchema, z.string().max(4_096)).optional(),
	stdin: z.string().max(65_536).optional(),
	targetId: z.string().trim().min(1).max(128),
	timeoutMs: z.number().int().min(200).max(120_000).default(15_000),
});
export type DeviceExecRequest = z.infer<typeof deviceExecRequestSchema>;

export const deviceExecResultSchema = z.object({
	durationMs: z.number().int().nonnegative(),
	exitCode: z.number().int(),
	ok: z.boolean(),
	stderr: z.string().max(DEVICE_EXEC_OUTPUT_MAX_CHARS),
	stdout: z.string().max(DEVICE_EXEC_OUTPUT_MAX_CHARS),
	targetId: z.string().trim().min(1).max(128),
	timedOut: z.boolean().optional(),
	truncated: z.boolean().optional(),
});
export type DeviceExecResult = z.infer<typeof deviceExecResultSchema>;

export const DEVICE_EMERGENCY_STOP_RPC = "device-control.emergencyStop" as const;
export const DEVICE_SNAPSHOT_RPC = "device-control.snapshot" as const;
export const DEVICE_GOAL_OBSERVE_RPC = "device-control.goalObserve" as const;
export const DEVICE_STOP_ACTION_POLICY_RPC = "device-control.stopActionPolicy" as const;
