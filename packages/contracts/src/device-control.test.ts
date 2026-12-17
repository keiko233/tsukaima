import { describe, expect, test } from "bun:test";
import {
	deviceActRequestSchema,
	deviceActionStepSchema,
	deviceHostEnvelopeSchema,
	deviceNodeEnvelopeSchema,
	deviceObservationResultSchema,
	deviceWatcherSpecSchema,
	normalizedBoundsCenter,
	normalizedToPixel,
	pixelBoundsToNormalized,
} from "./index.ts";

describe("device-control contracts", () => {
	test("maps pixel bounds to normalized [0, 1000] space and resolves centers", () => {
		const bounds = pixelBoundsToNormalized(
			{ x1: 960, x2: 1440, y1: 540, y2: 810 },
			{ height: 1080, width: 1920 },
		);
		expect(bounds).toEqual({
			height: 250,
			width: 250,
			x: 500,
			y: 500,
		});
		const center = normalizedBoundsCenter(bounds);
		expect(center).toEqual({ x: 625, y: 625 });
		expect(normalizedToPixel(center, { height: 1080, width: 1920 })).toEqual({
			x: 1200,
			y: 675,
		});
	});

	test("clamps out-of-range pixel bounds safely into [0, 1000]", () => {
		const bounds = pixelBoundsToNormalized(
			{ x1: -20, x2: 2500, y1: -10, y2: 1200 },
			{ height: 1000, width: 2000 },
		);
		expect(bounds).toEqual({
			height: 1000,
			width: 1000,
			x: 0,
			y: 0,
		});
		expect(normalizedToPixel({ x: 1000, y: 1000 }, { height: 1080, width: 1920 })).toEqual({
			x: 1919,
			y: 1079,
		});
	});

	test("validates observation snapshots with #ref accessibility nodes and SoM frame", () => {
		const parsed = deviceObservationResultSchema.parse({
			activeApp: { packageName: "com.hypergryph.arknights", title: "Arknights" },
			capturedAtMs: 1_765_000_000_000,
			compactTree: '[#1 button "Start Action" (840,890)]',
			frame: {
				base64Data: "iVBORw0KGgo=",
				height: 1080,
				mimeType: "image/png",
				somAnnotated: true,
				width: 1920,
			},
			resolution: { height: 1080, width: 1920 },
			targetId: "android:emulator-5554",
			uiNodes: [
				{
					bounds: { height: 80, width: 180, x: 750, y: 850 },
					enabled: true,
					interactive: true,
					label: "Start Action",
					ref: "#1",
					role: "button",
				},
			],
		});
		expect(parsed.uiNodes?.[0]?.ref).toBe("#1");
		expect(
			deviceObservationResultSchema.safeParse({
				...parsed,
				uiNodes: [{ ...parsed.uiNodes?.[0], ref: "bad-ref" }],
			}).success,
		).toBe(false);
	});

	test("validates multi-step micro-macros across pointer, touch, keyboard, gamepad, and UI guards", () => {
		const act = deviceActRequestSchema.parse({
			observeAfter: true,
			steps: [
				{ action: "click", kind: "pointer", targetRef: "#1" },
				{
					action: "swipe",
					durationMs: 320,
					kind: "touch",
					toX: 640,
					toY: 420,
					x: 220,
					y: 880,
				},
				{ action: "type_text", kind: "keyboard", text: "明日方舟 PVE 协同" },
				{
					buttons: ["A"],
					holdMs: 250,
					kind: "gamepad",
					leftStick: { x: 0, y: 0.85 },
				},
				{ kind: "wait_ui", textContains: "Deployment", timeoutMs: 2500 },
				{ kind: "assert_text", textContains: "Connection Lost", negate: true },
			],
			targetId: "linux:x11-0",
		});
		expect(act.steps).toHaveLength(6);
		expect(act.yieldOnHumanInput).toBe(true);
	});

	test("validates continuous path gestures and bounded waypoints for pointer and touch", () => {
		const act = deviceActRequestSchema.parse({
			settleMs: 0,
			steps: [
				{
					action: "path",
					durationMs: 140,
					kind: "touch",
					waypoints: [
						{ holdMs: 80, x: 120, y: 860 },
						{ holdMs: 120, x: 520, y: 430 },
						{ x: 690, y: 360 },
					],
				},
				{
					action: "path",
					kind: "pointer",
					waypoints: [
						{ x: 100, y: 200 },
						{ x: 300, y: 400 },
					],
				},
			],
			targetId: "android:waypoint-1",
		});
		expect(act.steps).toHaveLength(2);
		expect(act.steps[0]).toEqual(
			expect.objectContaining({
				action: "path",
				durationMs: 140,
				kind: "touch",
				waypoints: [
					{ holdMs: 80, x: 120, y: 860 },
					{ holdMs: 120, x: 520, y: 430 },
					{ x: 690, y: 360 },
				],
			}),
		);
		expect(act.steps[1]).toEqual(expect.objectContaining({ action: "path", kind: "pointer" }));

		const invalidSteps: unknown[] = [
			{ action: "path", kind: "touch" },
			{ action: "path", kind: "touch", waypoints: [{ x: 100, y: 100 }] },
			{
				action: "path",
				kind: "touch",
				waypoints: Array.from({ length: 17 }, (_, index) => ({ x: index, y: 100 })),
			},
			{
				action: "path",
				kind: "touch",
				waypoints: [
					{ x: 100, y: 100 },
					{ x: 1_001, y: 100 },
				],
			},
			{
				action: "path",
				kind: "touch",
				waypoints: [
					{ holdMs: 2_001, x: 100, y: 100 },
					{ x: 200, y: 200 },
				],
			},
			{
				action: "path",
				durationMs: 2_001,
				kind: "touch",
				waypoints: [
					{ x: 100, y: 100 },
					{ x: 200, y: 200 },
				],
			},
			{
				action: "path",
				kind: "touch",
				waypoints: Array.from({ length: 16 }, () => ({ holdMs: 2_000, x: 100, y: 100 })),
			},
			{
				action: "drag",
				kind: "pointer",
				waypoints: [
					{ x: 100, y: 100 },
					{ x: 200, y: 200 },
				],
			},
		];
		for (const step of invalidSteps) {
			expect(deviceActionStepSchema.safeParse(step).success).toBe(false);
		}
	});

	test("accepts gesture hold timing on pointer drag and touch swipe steps", () => {
		const drag = deviceActionStepSchema.parse({
			action: "drag",
			holdEndMs: 240,
			holdStartMs: 120,
			kind: "pointer",
			toX: 600,
			toY: 700,
			x: 200,
			y: 300,
		});
		expect(drag).toEqual(
			expect.objectContaining({
				action: "drag",
				holdEndMs: 240,
				holdStartMs: 120,
				kind: "pointer",
			}),
		);

		const swipe = deviceActionStepSchema.parse({
			action: "swipe",
			durationMs: 320,
			holdEndMs: 0,
			holdStartMs: 2_000,
			kind: "touch",
			toX: 640,
			toY: 420,
			x: 220,
			y: 880,
		});
		expect(swipe).toEqual(
			expect.objectContaining({
				action: "swipe",
				holdEndMs: 0,
				holdStartMs: 2_000,
				kind: "touch",
			}),
		);

		const invalidSteps: unknown[] = [
			{ action: "drag", holdEndMs: 500, holdStartMs: -1, kind: "pointer" },
			{ action: "drag", holdEndMs: 2_001, holdStartMs: 100, kind: "pointer" },
			{ action: "swipe", holdEndMs: -10, holdStartMs: 100, kind: "touch" },
			{ action: "swipe", holdEndMs: 100, holdStartMs: 2_001, kind: "touch" },
		];
		for (const step of invalidSteps) {
			expect(deviceActionStepSchema.safeParse(step).success).toBe(false);
		}
	});

	test("validates edge watcher specs and bidirectional WS JSON-RPC envelopes", () => {
		const watcher = deviceWatcherSpecSchema.parse({
			condition: {
				comparator: "lt",
				kind: "roi_luma",
				roi: { height: 40, width: 200, x: 50, y: 30 },
				threshold: 45,
			},
			conversationId: "conv-1",
			createdAtMs: 1_765_000_000_000,
			intervalMs: 500,
			label: "Low HP bar alert",
			targetId: "linux:x11-0",
			watcherId: "watch-hp-1",
		});
		const hostCmd = deviceHostEnvelopeSchema.parse({
			payload: { command: "watch.upsert", watcher },
			requestId: "req-42",
			type: "host.command",
		});
		expect(hostCmd.type).toBe("host.command");

		const nodeHello = deviceNodeEnvelopeSchema.parse({
			hostname: "workstation-1080",
			nodeId: "node-local",
			nodeName: "GTX 1080 Linux Rig",
			targets: [
				{
					capabilities: ["frame.capture", "ui.tree", "pointer", "keyboard", "autopilot"],
					label: "Linux X11 Primary Display",
					platform: "linux",
					resolution: { height: 1080, width: 1920 },
					targetId: "linux:display-0",
				},
			],
			type: "node.hello",
			version: "0.47.7",
		});
		expect(nodeHello.type).toBe("node.hello");
	});
});
