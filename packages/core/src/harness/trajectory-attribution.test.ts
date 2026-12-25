import { describe, expect, test } from "bun:test";
import { TrajectoryRecorder, type DeterministicStepAssertion } from "./trajectory-attribution.ts";

describe("Who&When deterministic trajectory attribution & MAST taxonomy", () => {
	test("separates infra faults from agent errors and pinpoints earliest decisive non-infra step", () => {
		const recorder = new TrajectoryRecorder();
		recorder.record({
			actor: "provider_gateway",
			detail: "429 Too Many Requests",
			errorCode: "RATE_LIMIT",
			kind: "infra_fault",
			ok: false,
			timestampMs: 1_000,
		});
		recorder.record({
			actor: "planner",
			detail: "Dispatched tool call",
			kind: "agent_action",
			ok: true,
			timestampMs: 1_200,
		});
		recorder.record({
			actor: "mcp_worker",
			detail: "Schema validation failed on required arg",
			errorCode: "INVALID_ARGS",
			kind: "tool_call",
			ok: false,
			timestampMs: 1_500,
		});

		const assertions: readonly DeterministicStepAssertion[] = [
			{
				check: (steps) => steps.some((s) => s.kind === "verification" && s.ok),
				failureMode: "FM-3.2_no_or_incomplete_verification",
				name: "requires_passing_verification_step",
			},
		];

		const report = recorder.evaluate(assertions);
		expect(report.infraFaultCount).toBe(1);
		expect(report.infraFaultStepIndices).toEqual([0]);
		expect(report.decisiveStepIndex).toBe(2);
		expect(report.responsibleActor).toBe("mcp_worker");
		expect(report.failedAssertions).toEqual([
			{
				failureMode: "FM-3.2_no_or_incomplete_verification",
				name: "requires_passing_verification_step",
			},
		]);
	});
});
