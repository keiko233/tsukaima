import { describe, expect, test } from "bun:test";
import type { DeviceActionStep } from "@tsukaima/contracts";
import type { DeviceControlConfig } from "./config.ts";
import { evaluateStepIntentFence } from "./policy-fence.ts";

const config: DeviceControlConfig = {
	adminOnlyAct: true,
	allowRemoteShell: false,
	blockedAppPatterns: ["1password"],
	commandTimeoutMs: 15_000,
	defaultAllowedApps: [],
	enabled: true,
	hostAdbEnabled: false,
	hostAdbPollIntervalMs: 10_000,
	hostSshEnabled: false,
	hostSshPollIntervalMs: 15_000,
	yieldCooldownMs: 3_000,
};

function touchPath(waypoints: { holdMs?: number; x: number; y: number }[]): DeviceActionStep {
	return {
		action: "path",
		kind: "touch",
		waypoints,
	};
}

describe("device action gesture policy fences", () => {
	test("allows a bounded continuous path gesture", () => {
		const decision = evaluateStepIntentFence(
			[
				touchPath([
					{ holdMs: 80, x: 120, y: 860 },
					{ holdMs: 120, x: 520, y: 430 },
					{ x: 690, y: 360 },
				]),
			],
			config,
		);
		expect(decision).toEqual({ allowed: true });
	});

	test("denies path gestures with missing, out-of-range, or unbounded waypoints", () => {
		const cases: readonly {
			readonly detail: string;
			readonly step: DeviceActionStep;
		}[] = [
			{
				detail: "path_waypoints_required",
				step: { action: "path", kind: "touch" } as unknown as DeviceActionStep,
			},
			{
				detail: "path_waypoints_out_of_range",
				step: touchPath([{ x: 100, y: 100 }]),
			},
			{
				detail: "path_waypoints_out_of_range",
				step: touchPath(Array.from({ length: 17 }, (_, index) => ({ x: index, y: 100 }))),
			},
			{
				detail: "path_coordinate_out_of_range",
				step: touchPath([
					{ x: 100, y: 100 },
					{ x: 1_001, y: 100 },
				]),
			},
			{
				detail: "path_hold_out_of_range",
				step: touchPath([
					{ holdMs: 2_001, x: 100, y: 100 },
					{ x: 200, y: 200 },
				]),
			},
			{
				detail: "path_segment_duration_out_of_range",
				step: {
					action: "path",
					durationMs: 2_001,
					kind: "touch",
					waypoints: [
						{ x: 100, y: 100 },
						{ x: 200, y: 200 },
					],
				},
			},
			{
				detail: "path_total_duration_exceeded",
				step: touchPath(Array.from({ length: 16 }, () => ({ holdMs: 2_000, x: 100, y: 100 }))),
			},
		];
		for (const { detail, step } of cases) {
			expect(evaluateStepIntentFence([step], config)).toEqual({
				allowed: false,
				detail,
				reason: "gesture_bounds_exceeded",
			});
		}
	});

	test("does not let a valid path bypass blocked app intents", () => {
		const decision = evaluateStepIntentFence(
			[
				touchPath([
					{ x: 100, y: 100 },
					{ x: 300, y: 300 },
				]),
				{ action: "launch_app", kind: "system", target: "com.agilebits.1password" },
			],
			config,
		);
		expect(decision).toEqual({
			allowed: false,
			detail: "1password",
			reason: "blocked_sensitive_app",
		});
	});
});
