import { describe, expect, test } from "bun:test";
import { goalStopPolicyInputSchema, goalStopPolicySchema } from "@tsukaima/contracts";
import {
	DeviceGoalAdapter,
	type DeviceGoalPort,
} from "../src/services/goals/device-goal-adapter.ts";
import {
	classifyGoalFailure,
	computeGoalRecoveryDelayMs,
	formatAutoRecoveryExhaustedReason,
	planGoalAutoRecovery,
} from "../src/services/goals/goal-recovery-policy.ts";
import type { GoalModelTurnPort } from "../src/services/goals/goal-runner.ts";
import {
	admin,
	createHarness,
	makeObservation,
	recoveryStepPayloads,
	ScriptedGoalAdapter,
	waitFor,
	withTestDb,
} from "./goal-auto-recovery-harness.ts";

describe("goal recovery classification and planning", () => {
	test("classifies transient, unknown-inflight, and fatal causes with fail-closed fallback", () => {
		const transient = [
			"step_timeout:180000ms",
			"command_timeout:autopilot",
			"frame_unavailable:waydroid_screencap_timeout",
			"frame_unavailable:x11_get_image_failed",
			"device_observe_timeout:30000ms",
			"plugin_rpc_timeout",
			"device_control_unavailable",
			"device_target_offline:android:demo-device",
			"device_node_disconnected:websocket_closed",
			"fast_path_circuit_breaker_open",
			"fast_path:CIRCUIT_BREAKER_BYPASS",
			"capture_failed",
		];
		for (const reason of transient) {
			expect(classifyGoalFailure(reason).classification).toBe("recoverable_transient");
		}

		const unknownInflight = [
			"unknown_action_outcome_after_error:step_timeout:180000ms",
			"unknown_inflight",
			"device_dispatch_chunk_timeout:15000ms",
			"device_send_fast_input_timeout:3000ms",
			"device_act_timeout",
		];
		for (const reason of unknownInflight) {
			expect(classifyGoalFailure(reason).classification).toBe("recoverable_unknown_inflight");
		}

		const fatal = [
			"admin_required",
			"policy_denied",
			"surface_denied",
			"capability_revoked:device.control",
			"target_missing_capability:device.control",
			"human_takeover",
			"fast_path:USER_PHYSICAL_PREEMPTED",
			"paused_by_user",
			"stopped_by_user",
			"emergency_stop",
			"max_model_turns_reached:120",
			"max_actions_reached:400",
			"max_wall_time_reached:2400000",
			"max_cost_reached:1",
			"device_action_budget_exhausted",
			"budget_exhausted",
			"PRIVACY_TOPLEVEL_BLOCKED",
			"PRIVACY_ENUM_UNAVAILABLE_FAIL_CLOSED",
			"RISK_CONFIRMATION_REQUIRED",
			"fast_path:KEY_ENTER_UNWHITELISTED_BLOCKED",
			"stagnant_screen_detected:3",
			"mystery_failure",
		];
		for (const reason of fatal) {
			expect(classifyGoalFailure(reason).classification).toBe("fatal");
		}

		expect(
			classifyGoalFailure("step_timeout:180000ms", { budgetExhausted: true }).classification,
		).toBe("fatal");
		expect(
			classifyGoalFailure("step_timeout:180000ms", { consecutiveFailuresExhausted: true })
				.classification,
		).toBe("fatal");
		expect(
			classifyGoalFailure("step_timeout:180000ms", { humanTakeover: true }).classification,
		).toBe("fatal");
		expect(
			classifyGoalFailure("step_timeout:180000ms", { policyDenied: true }).classification,
		).toBe("fatal");
		expect(
			classifyGoalFailure("step_timeout:180000ms", { sideEffectUnknown: true }).classification,
		).toBe("recoverable_unknown_inflight");
	});

	test("computes capped exponential backoff, window resets, and exhaustion reasons", () => {
		const policy = {
			backoffBaseMs: 100,
			backoffMaxMs: 350,
			enabled: true,
			maxAttempts: 3,
			windowMs: 1_000,
		};
		expect(computeGoalRecoveryDelayMs(policy, 1, () => 0)).toBe(100);
		expect(computeGoalRecoveryDelayMs(policy, 2, () => 0)).toBe(200);
		expect(computeGoalRecoveryDelayMs(policy, 3, () => 0)).toBe(350);
		expect(computeGoalRecoveryDelayMs(policy, 4, () => 1)).toBe(350);

		const first = planGoalAutoRecovery({
			classification: "recoverable_transient",
			nowMs: 1_000,
			policy,
			random: () => 0,
			reason: "step_timeout:180000ms",
			recovery: undefined,
		});
		expect(first.action).toBe("scheduled");
		if (first.action !== "scheduled") throw new Error("expected scheduled plan");
		expect(first).toMatchObject({ attempt: 1, delayMs: 100, nextResumeAtMs: 1_100 });

		const second = planGoalAutoRecovery({
			classification: "recoverable_unknown_inflight",
			nowMs: 1_100,
			policy,
			random: () => 0,
			reason: "unknown_action_outcome_after_error:step_timeout",
			recovery: first.state,
		});
		expect(second.action).toBe("scheduled");
		if (second.action !== "scheduled") throw new Error("expected scheduled plan");
		expect(second).toMatchObject({ attempt: 2, delayMs: 200, nextResumeAtMs: 1_300 });

		const third = planGoalAutoRecovery({
			classification: "recoverable_transient",
			nowMs: 1_300,
			policy,
			random: () => 0,
			reason: "frame_unavailable",
			recovery: second.state,
		});
		expect(third.action).toBe("scheduled");
		if (third.action !== "scheduled") throw new Error("expected scheduled plan");
		expect(third).toMatchObject({ attempt: 3, delayMs: 350 });

		const exhausted = planGoalAutoRecovery({
			classification: "recoverable_transient",
			nowMs: 1_650,
			policy,
			random: () => 0,
			reason: "frame_unavailable",
			recovery: third.state,
		});
		expect(exhausted.action).toBe("exhausted");
		if (exhausted.action !== "exhausted") throw new Error("expected exhausted plan");
		expect(exhausted.attempts).toBe(3);
		expect(
			formatAutoRecoveryExhaustedReason(
				exhausted.attempts,
				policy.maxAttempts,
				"frame_unavailable",
			),
		).toContain("3/3");

		const windowReset = planGoalAutoRecovery({
			classification: "recoverable_transient",
			nowMs: 1_001 + policy.windowMs,
			policy,
			random: () => 0,
			reason: "frame_unavailable",
			recovery: third.state,
		});
		expect(windowReset.action).toBe("scheduled");
		if (windowReset.action === "scheduled") {
			expect(windowReset.attempt).toBe(1);
		}
	});

	test("accepts partial autoRecover input, fills defaults, and keeps legacy goals off", () => {
		expect(goalStopPolicyInputSchema.parse({ autoRecover: { enabled: true } })).toMatchObject({
			autoRecover: { enabled: true },
		});
		expect(goalStopPolicySchema.parse({ autoRecover: { enabled: true } }).autoRecover).toEqual({
			backoffBaseMs: 5_000,
			backoffMaxMs: 120_000,
			enabled: true,
			maxAttempts: 5,
			windowMs: 1_800_000,
		});
		expect(goalStopPolicySchema.parse({}).autoRecover).toBeUndefined();
	});
});

describe("Goal auto-recovery runtime", () => {
	test("schedules growing transient retries, resets counters after success, and resets on a fresh window", async () => {
		await withTestDb(async (db) => {
			let recoveryDuringSuccess: unknown;
			let recoveryAfterReset: unknown;
			const adapter = new ScriptedGoalAdapter([
				() => ({
					kind: "needs_attention",
					modelTurnUsed: false,
					reason: "frame_unavailable:x11_get_image_failed",
					stagnantObservations: 1,
				}),
				() => ({
					kind: "needs_attention",
					modelTurnUsed: false,
					reason: "frame_unavailable:x11_get_image_failed",
					stagnantObservations: 2,
				}),
				(context) => {
					recoveryDuringSuccess = context.goal.checkpoint.recovery;
					return {
						kind: "continue",
						modelTurnUsed: true,
						nextRunAfterMs: 10,
						stage: "operating",
						summary: "frame recovered",
					};
				},
				(context) => {
					recoveryAfterReset = context.goal.checkpoint.recovery;
					return {
						kind: "needs_attention",
						modelTurnUsed: false,
						reason: "command_timeout:autopilot",
					};
				},
				() => ({ kind: "complete", modelTurnUsed: true, summary: "recovered cleanly" }),
			]);
			const h = createHarness(db, { adapter, random: () => 0 });
			try {
				const started = await h.service.startGoal(admin, {
					adapterKind: "scripted",
					budget: { maxModelTurns: 20 },
					objective: "Synthetic transient recovery",
					stopPolicy: {
						autoRecover: {
							backoffBaseMs: 20,
							backoffMaxMs: 80,
							enabled: true,
							maxAttempts: 5,
							windowMs: 60_000,
						},
					},
				});
				await waitFor(() => h.repo.get(started.goalId)?.status === "completed");

				expect(adapter.calls).toBe(5);
				expect(recoveryDuringSuccess).toMatchObject({
					attempts: 2,
					lastClassification: "recoverable_transient",
					pending: false,
				});
				expect(recoveryAfterReset).toBeUndefined();

				const goal = h.repo.get(started.goalId)!;
				expect(goal.checkpoint.recovery).toBeUndefined();
				expect(goal.usage).toMatchObject({ actions: 0, modelTurns: 2, stagnantObservations: 0 });

				const scheduled = recoveryStepPayloads(h.service, started.goalId).filter(
					(payload) => payload.recovery?.decision === "scheduled",
				);
				expect(scheduled.map((payload) => payload.recovery?.attempt)).toEqual([1, 2, 1]);
				expect(scheduled.map((payload) => payload.recovery?.delayMs)).toEqual([20, 40, 20]);
				expect(
					scheduled.every(
						(payload) => payload.recovery?.classification === "recoverable_transient",
					),
				).toBe(true);
				const resets = recoveryStepPayloads(h.service, started.goalId).filter(
					(payload) => payload.recovery?.decision === "reset",
				);
				expect(resets).toHaveLength(2);
				expect(
					h.audits.filter((entry) => entry.action === "goal.auto_recover.scheduled"),
				).toHaveLength(3);
				expect(
					h.audits.filter((entry) => entry.action === "goal.auto_recover.resumed"),
				).toHaveLength(3);
			} finally {
				await h.service.stop();
			}
		});
	});

	test("unknown-inflight recovery re-observes and injects UNKNOWN_INFLIGHT_ACTION without replaying", async () => {
		await withTestDb(async (db) => {
			const timeline: string[] = [];
			const prompts: string[] = [];
			const imagesSeen: Array<readonly { readonly data: string }[] | undefined> = [];
			let observeCalls = 0;
			const port: DeviceGoalPort = {
				emergencyStop: async () => {},
				hasTarget: () => true,
				observe: async () => {
					observeCalls += 1;
					timeline.push(`observe:${observeCalls}`);
					return makeObservation(observeCalls === 1 ? "FRAME_ONE" : "FRAME_TWO");
				},
				stopActionPolicy: async () => undefined,
			};
			let modelCalls = 0;
			const adapter = new DeviceGoalAdapter(() => port);
			const modelPort: GoalModelTurnPort = {
				async runGoalTurn({ images, prompt, signal }) {
					modelCalls += 1;
					timeline.push(`model:${modelCalls}`);
					prompts.push(prompt);
					imagesSeen.push(images);
					if (modelCalls === 1) {
						return new Promise((_resolve, reject) => {
							signal.addEventListener(
								"abort",
								() => reject(signal.reason ?? new Error("aborted")),
								{ once: true },
							);
						});
					}
					return { text: "GOAL_DONE: Verified the live screen before continuing" };
				},
			};
			const h = createHarness(db, {
				adapter,
				modelPort,
				random: () => 0,
				stepMaxMs: 120,
				stepTimeoutMs: 50,
			});
			try {
				const started = await h.service.startGoal(admin, {
					adapterKind: "device",
					objective: "Synthetic unknown inflight",
					stopPolicy: {
						autoRecover: {
							backoffBaseMs: 20,
							backoffMaxMs: 40,
							enabled: true,
							maxAttempts: 3,
							windowMs: 60_000,
						},
					},
					targetId: "android:demo-device",
				});
				await waitFor(() => h.repo.get(started.goalId)?.status === "completed", 4_000);

				expect(timeline).toEqual(["observe:1", "model:1", "observe:2", "model:2"]);
				expect(prompts[0]).not.toContain("[UNKNOWN_INFLIGHT_ACTION");
				expect(prompts[1]).toContain("[UNKNOWN_INFLIGHT_ACTION:");
				expect(imagesSeen[1]?.[0]?.data).toBe("FRAME_TWO");

				const goal = h.repo.get(started.goalId)!;
				expect(goal.usage.modelTurns).toBe(2);
				expect(goal.checkpoint.recovery).toBeUndefined();
				const events = h.service.listEvents(admin, started.goalId);
				expect(events.some((event) => event.eventType === "needs_attention")).toBe(false);
				const resume = events.find((event) => event.eventType === "resume_requested");
				expect(resume?.payload).toMatchObject({
					attempt: 1,
					classification: "recoverable_unknown_inflight",
					maxAttempts: 3,
					reason: "auto_recovery_resume",
				});

				const steps = recoveryStepPayloads(h.service, started.goalId);
				expect(
					steps
						.filter((payload) => payload.recovery?.decision === "scheduled")
						.map((payload) => payload.recovery?.classification),
				).toEqual(["recoverable_unknown_inflight"]);
				expect(
					steps
						.filter((payload) => payload.recovery?.decision === "resumed")
						.map((payload) => payload.recovery?.classification),
				).toEqual(["recoverable_unknown_inflight"]);
				expect(
					h.audits.find((entry) => entry.action === "goal.auto_recover.scheduled")?.payload,
				).toMatchObject({
					attempt: 1,
					classification: "recoverable_unknown_inflight",
				});
				expect(h.audits.some((entry) => entry.action === "goal.auto_recover.resumed")).toBe(true);
			} finally {
				await h.service.stop();
			}
		});
	});

	test("never auto-resumes fatal, policy-denied, human-takeover, or budget-stopped Goals", async () => {
		await withTestDb(async (db) => {
			const fatalReasons = [
				"policy_denied:device_exec",
				"admin_required",
				"fast_path:RISK_CONFIRMATION_REQUIRED",
				"PRIVACY_TOPLEVEL_BLOCKED",
			];
			for (const reason of fatalReasons) {
				const adapter = new ScriptedGoalAdapter([
					() => ({ kind: "needs_attention", modelTurnUsed: false, reason }),
				]);
				const h = createHarness(db, { adapter, random: () => 0 });
				try {
					const started = await h.service.startGoal(admin, {
						adapterKind: "scripted",
						objective: `Synthetic fatal ${reason}`,
						stopPolicy: {
							autoRecover: {
								backoffBaseMs: 10,
								backoffMaxMs: 20,
								enabled: true,
								maxAttempts: 3,
								windowMs: 60_000,
							},
						},
					});
					await waitFor(() => h.repo.get(started.goalId)?.status === "needs_attention");
					await Bun.sleep(50);
					const goal = h.repo.get(started.goalId)!;
					expect(goal.status).toBe("needs_attention");
					expect(goal.checkpoint.recovery).toMatchObject({
						attempts: 0,
						lastClassification: "fatal",
						pending: false,
					});
					expect(adapter.calls).toBe(1);
					expect(
						h.audits.some(
							(entry) =>
								entry.action === "goal.auto_recover.suppressed" && entry.result === "denied",
						),
					).toBe(true);
					expect(h.audits.some((entry) => entry.action === "goal.auto_recover.scheduled")).toBe(
						false,
					);
				} finally {
					await h.service.stop();
				}
			}

			const takeoverAdapter = new ScriptedGoalAdapter([
				() => ({ kind: "wait", modelTurnUsed: false, nextRunAfterMs: 5_000, reason: "waiting" }),
			]);
			const takeover = createHarness(db, { adapter: takeoverAdapter, random: () => 0 });
			try {
				const started = await takeover.service.startGoal(admin, {
					adapterKind: "scripted",
					objective: "Synthetic human takeover",
					stopPolicy: {
						autoRecover: {
							backoffBaseMs: 10,
							backoffMaxMs: 20,
							enabled: true,
							maxAttempts: 3,
							windowMs: 60_000,
						},
					},
				});
				await waitFor(() => takeover.repo.get(started.goalId)?.status === "waiting");
				await takeover.service.humanTakeover(admin, {
					goalId: started.goalId,
					reason: "operator_preempted",
				});
				await Bun.sleep(50);
				const goal = takeover.repo.get(started.goalId)!;
				expect(goal.status).toBe("paused");
				expect(goal.checkpoint.recovery).toMatchObject({
					lastClassification: "fatal",
					pending: false,
				});
				expect(takeoverAdapter.calls).toBe(1);
				expect(
					takeover.audits.some((entry) => entry.action === "goal.auto_recover.scheduled"),
				).toBe(false);
			} finally {
				await takeover.service.stop();
			}

			const activeCapabilities = new Set<string>(["device.control"]);
			const capabilityAdapter = new ScriptedGoalAdapter([
				() => ({ kind: "wait", modelTurnUsed: false, nextRunAfterMs: 5_000, reason: "waiting" }),
			]);
			const capability = createHarness(db, {
				activeCapabilities: () => activeCapabilities,
				adapter: capabilityAdapter,
				random: () => 0,
			});
			try {
				const started = await capability.service.startGoal(admin, {
					adapterKind: "scripted",
					allowedCapabilities: ["device.control"],
					objective: "Synthetic capability revocation",
					stopPolicy: {
						autoRecover: {
							backoffBaseMs: 10,
							backoffMaxMs: 20,
							enabled: true,
							maxAttempts: 3,
							windowMs: 60_000,
						},
					},
				});
				await waitFor(() => capability.repo.get(started.goalId)?.status === "waiting");
				activeCapabilities.delete("device.control");
				await capability.service.sendToGoal(admin, {
					goalId: started.goalId,
					message: "continue",
					mode: "steer",
				});
				await waitFor(() => capability.repo.get(started.goalId)?.status === "needs_attention");
				await Bun.sleep(50);
				const goal = capability.repo.get(started.goalId)!;
				expect(goal.status).toBe("needs_attention");
				expect(goal.failureReason).toBe("capability_revoked:device.control");
				expect(goal.checkpoint.recovery).toMatchObject({
					lastClassification: "fatal",
					pending: false,
				});
				expect(capabilityAdapter.calls).toBe(1);
			} finally {
				await capability.service.stop();
			}

			const budgetAdapter = new ScriptedGoalAdapter([
				() => ({
					kind: "continue",
					modelTurnUsed: true,
					nextRunAfterMs: 10,
					stage: "operating",
					summary: "turn one",
				}),
			]);
			const budget = createHarness(db, { adapter: budgetAdapter, random: () => 0 });
			try {
				const started = await budget.service.startGoal(admin, {
					adapterKind: "scripted",
					budget: { maxModelTurns: 1 },
					objective: "Synthetic budget stop",
					stopPolicy: {
						autoRecover: {
							backoffBaseMs: 10,
							backoffMaxMs: 20,
							enabled: true,
							maxAttempts: 3,
							windowMs: 60_000,
						},
						onBudgetExhausted: "needs_attention",
					},
				});
				await waitFor(() => budget.repo.get(started.goalId)?.status === "needs_attention");
				await Bun.sleep(50);
				const goal = budget.repo.get(started.goalId)!;
				expect(goal.status).toBe("needs_attention");
				expect(goal.checkpoint.lastReason).toContain("max_model_turns_reached");
				expect(goal.checkpoint.recovery?.pending ?? false).toBe(false);
				expect(budgetAdapter.calls).toBe(1);
			} finally {
				await budget.service.stop();
			}
		});
	});

	test("exhausts attempts into needs_attention with one parent notification and no further retries", async () => {
		await withTestDb(async (db) => {
			const adapter = new ScriptedGoalAdapter([
				() => ({
					kind: "needs_attention",
					modelTurnUsed: false,
					reason: "frame_unavailable:x11_get_image_failed",
				}),
			]);
			const h = createHarness(db, { adapter, random: () => 0 });
			try {
				const started = await h.service.startGoal(admin, {
					adapterKind: "scripted",
					objective: "Synthetic exhaustion",
					stopPolicy: {
						autoRecover: {
							backoffBaseMs: 15,
							backoffMaxMs: 30,
							enabled: true,
							maxAttempts: 2,
							windowMs: 60_000,
						},
					},
				});
				await waitFor(
					() =>
						h.repo.get(started.goalId)?.status === "needs_attention" &&
						h.notifications.length === 1,
				);
				await Bun.sleep(80);

				const goal = h.repo.get(started.goalId)!;
				expect(goal.status).toBe("needs_attention");
				expect(goal.failureReason).toMatch(/^auto_recovery_exhausted:2\/2:/u);
				expect(goal.checkpoint.recovery).toMatchObject({
					attempts: 2,
					lastClassification: "recoverable_transient",
					pending: false,
				});
				expect(adapter.calls).toBe(3);
				expect(h.notifications).toHaveLength(1);
				expect(h.notifications[0]).toContain("auto_recovery_exhausted:2/2");

				const scheduled = recoveryStepPayloads(h.service, started.goalId).filter(
					(payload) => payload.recovery?.decision === "scheduled",
				);
				expect(scheduled.map((payload) => payload.recovery?.delayMs)).toEqual([15, 30]);
				const exhausted = recoveryStepPayloads(h.service, started.goalId).find(
					(payload) => payload.recovery?.decision === "exhausted",
				);
				expect(exhausted?.recovery).toMatchObject({ attempt: 2, maxAttempts: 2 });
				expect(
					h.audits.filter((entry) => entry.action === "goal.auto_recover.exhausted"),
				).toHaveLength(1);
				expect(
					h.service
						.listEvents(admin, started.goalId)
						.filter((event) => event.eventType === "needs_attention"),
				).toHaveLength(1);
			} finally {
				await h.service.stop();
			}
		});
	});

	test("restart re-arms a persisted pending auto-resume without manual intervention", async () => {
		await withTestDb(async (db) => {
			const firstAdapter = new ScriptedGoalAdapter([
				() => ({
					kind: "needs_attention",
					modelTurnUsed: false,
					reason: "frame_unavailable:x11_get_image_failed",
				}),
			]);
			const first = createHarness(db, { adapter: firstAdapter, random: () => 0 });
			const started = await first.service.startGoal(admin, {
				adapterKind: "scripted",
				objective: "Synthetic restart recovery",
				stopPolicy: {
					autoRecover: {
						backoffBaseMs: 150,
						backoffMaxMs: 300,
						enabled: true,
						maxAttempts: 3,
						windowMs: 60_000,
					},
				},
			});
			await waitFor(() => {
				const goal = first.repo.get(started.goalId);
				return goal?.status === "waiting" && goal.checkpoint.recovery?.pending === true;
			});
			const beforeStop = first.repo.get(started.goalId)!;
			expect(beforeStop.checkpoint.recovery).toMatchObject({
				attempts: 1,
				lastClassification: "recoverable_transient",
				pending: true,
			});
			await first.service.stop();
			expect(first.repo.get(started.goalId)!.status).toBe("waiting");
			expect(firstAdapter.calls).toBe(1);

			const resumedAdapter = new ScriptedGoalAdapter([
				() => ({ kind: "complete", modelTurnUsed: true, summary: "resumed after restart" }),
			]);
			const second = createHarness(db, { adapter: resumedAdapter, random: () => 0 });
			try {
				await second.service.start();
				expect(second.repo.get(started.goalId)!.status).toBe("waiting");
				await waitFor(() => second.repo.get(started.goalId)?.status === "completed", 4_000);
				expect(resumedAdapter.calls).toBe(1);
				const resumedEvents = second.service
					.listEvents(admin, started.goalId)
					.filter((event) => event.eventType === "resume_requested");
				expect(resumedEvents).toHaveLength(1);
				expect(resumedEvents[0]?.payload).toMatchObject({
					attempt: 1,
					classification: "recoverable_transient",
					reason: "auto_recovery_resume",
				});
				expect(second.audits.some((entry) => entry.action === "goal.auto_recover.resumed")).toBe(
					true,
				);
			} finally {
				await second.service.stop();
			}
		});
	});

	test("device frame-unavailable observations back off without consuming model turns or actions, then reset", async () => {
		await withTestDb(async (db) => {
			let observeCalls = 0;
			const port: DeviceGoalPort = {
				emergencyStop: async () => {},
				hasTarget: () => true,
				observe: async () => {
					observeCalls += 1;
					return observeCalls <= 2
						? makeObservation(undefined, "waydroid_screencap_timeout")
						: makeObservation(`RECOVERED_FRAME_${observeCalls}`);
				},
				stopActionPolicy: async () => undefined,
			};
			let modelCalls = 0;
			const adapter = new DeviceGoalAdapter(() => port);
			const h = createHarness(db, {
				adapter,
				modelPort: {
					async runGoalTurn() {
						modelCalls += 1;
						return { text: "GOAL_DONE: capture recovered" };
					},
				},
				random: () => 0,
			});
			try {
				const started = await h.service.startGoal(admin, {
					adapterKind: "device",
					objective: "Synthetic frame recovery",
					stopPolicy: {
						autoRecover: {
							backoffBaseMs: 20,
							backoffMaxMs: 40,
							enabled: true,
							maxAttempts: 4,
							windowMs: 60_000,
						},
					},
					targetId: "android:demo-device",
				});
				await waitFor(() => h.repo.get(started.goalId)?.status === "completed", 4_000);

				const goal = h.repo.get(started.goalId)!;
				expect(observeCalls).toBe(3);
				expect(modelCalls).toBe(1);
				expect(goal.usage).toMatchObject({ actions: 1, modelTurns: 1 });
				expect(goal.checkpoint.recovery).toBeUndefined();
				const scheduled = recoveryStepPayloads(h.service, started.goalId).filter(
					(payload) => payload.recovery?.decision === "scheduled",
				);
				expect(scheduled.map((payload) => payload.recovery?.delayMs)).toEqual([20, 40]);
				expect(
					recoveryStepPayloads(h.service, started.goalId).some(
						(payload) => payload.recovery?.decision === "reset",
					),
				).toBe(true);
			} finally {
				await h.service.stop();
			}
		});
	});

	test("node disconnect uses bounded auto-recovery while preserving default-off behavior", async () => {
		await withTestDb(async (db) => {
			const adapter = new ScriptedGoalAdapter([
				() => ({ kind: "wait", modelTurnUsed: false, nextRunAfterMs: 5_000, reason: "waiting" }),
				() => ({ kind: "complete", modelTurnUsed: true, summary: "reconnected" }),
			]);
			const h = createHarness(db, { adapter, random: () => 0 });
			try {
				const started = await h.service.startGoal(admin, {
					adapterKind: "scripted",
					objective: "Synthetic node reconnect",
					stopPolicy: {
						autoRecover: {
							backoffBaseMs: 20,
							backoffMaxMs: 40,
							enabled: true,
							maxAttempts: 3,
							windowMs: 60_000,
						},
					},
				});
				await waitFor(() => h.repo.get(started.goalId)?.status === "waiting");
				await h.service.handleExternalEvent({
					goalId: started.goalId,
					kind: "node.disconnected",
					reason: "websocket_closed",
				});
				const scheduled = h.repo.get(started.goalId)!;
				expect(scheduled.status).toBe("waiting");
				expect(scheduled.checkpoint.recovery).toMatchObject({
					attempts: 1,
					lastClassification: "recoverable_transient",
					pending: true,
				});
				await waitFor(() => h.repo.get(started.goalId)?.status === "completed", 4_000);
				expect(adapter.calls).toBe(2);
			} finally {
				await h.service.stop();
			}

			const disabledAdapter = new ScriptedGoalAdapter([
				() => ({
					kind: "needs_attention",
					modelTurnUsed: false,
					reason: "frame_unavailable:x11_get_image_failed",
				}),
			]);
			const disabled = createHarness(db, { adapter: disabledAdapter, random: () => 0 });
			try {
				const started = await disabled.service.startGoal(admin, {
					adapterKind: "scripted",
					objective: "Synthetic default-off behavior",
				});
				await waitFor(() => disabled.repo.get(started.goalId)?.status === "needs_attention");
				await Bun.sleep(60);
				const goal = disabled.repo.get(started.goalId)!;
				expect(goal.status).toBe("needs_attention");
				expect(goal.checkpoint.recovery).toBeUndefined();
				expect(disabledAdapter.calls).toBe(1);
				expect(disabled.notifications).toHaveLength(1);
				expect(disabled.audits.some((entry) => entry.action.startsWith("goal.auto_recover."))).toBe(
					false,
				);
			} finally {
				await disabled.service.stop();
			}
		});
	});
});
