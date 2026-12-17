import { createHash } from "node:crypto";
import type {
	DeviceActionPolicyRequest,
	DeviceActionPolicyState,
	DeviceObservationResult,
	GoalCheckpoint,
	GoalRecord,
	SubGoalSpec,
} from "@tsukaima/contracts";
import {
	isFastPathDeviceGoalPort,
	mapFastPathRunToGoalOutcome,
	parsePlannerFastSubGoalSpec,
} from "./fast-path-port-wiring.ts";
import { goalNotebookPromptLines } from "./goal-notebook-prompt.ts";
import { FastPathCircuitBreaker, FastPathRunner } from "./fast-path-runner.ts";
import {
	PluginDecisionClient,
	UNCONFIGURED_FAST_DECISION_MODELS,
	type FastDecisionClient,
	type FastDecisionModelPort,
} from "./fast-decision-client.ts";
import type {
	GoalAdapter,
	GoalStepContext,
	GoalStepOutcome,
	GoalTurnImage,
} from "./goal-adapter.ts";

export type DeviceGoalObservationResult = DeviceObservationResult & {
	readonly mediaId?: string;
};

/** Narrow structural port bridging Goal execution with device-control without coupling to lifecycle. */
export interface DeviceGoalPort {
	emergencyStop(targetId?: string): Promise<void>;
	hasTarget(targetId: string): boolean | Promise<boolean>;
	observe(
		targetId: string,
		signal?: AbortSignal,
		conversationId?: string,
	): Promise<DeviceGoalObservationResult>;
	stopActionPolicy(
		targetId: string,
		executionId?: string,
	): Promise<DeviceActionPolicyState | undefined>;
	startActionPolicy?(
		request: DeviceActionPolicyRequest,
		signal?: AbortSignal,
	): Promise<DeviceActionPolicyState>;
}

export interface DeviceGoalAdapterOptions {
	readonly circuitBreaker?: FastPathCircuitBreaker | undefined;
	readonly decisionClient?: FastDecisionClient | undefined;
	/** Plugin model API port backing the Fast-Path visual decision client. */
	readonly decisionModels?: FastDecisionModelPort | undefined;
	readonly fastPathRunner?: FastPathRunner | undefined;
}

const MAX_STAGNANT_OBSERVATIONS = 3;
const MAX_FRAME_UNAVAILABLE_OBSERVATIONS = 2;

export function computeObservationFingerprint(obs: DeviceObservationResult): string {
	const hash = createHash("sha256");
	hash.update(obs.activeApp?.packageName ?? "");
	hash.update("|");
	hash.update(obs.activeApp?.title ?? "");
	hash.update("|");
	hash.update(obs.frameUnavailableReason ?? "");
	hash.update("|");
	hash.update(obs.compactTree ?? "");
	hash.update("|");
	const base64 = obs.frame?.base64Data;
	if (base64 !== undefined && base64.length > 0) {
		const mid = Math.floor(base64.length / 2);
		hash.update(String(base64.length));
		hash.update("|");
		hash.update(base64.slice(0, 1_024));
		hash.update("|");
		hash.update(base64.slice(mid, mid + 2_048));
		hash.update("|");
		hash.update(base64.slice(-2_048));
	}
	return hash.digest("hex").slice(0, 24);
}

function resolveActiveAppId(obs: DeviceObservationResult): string {
	return obs.activeApp?.packageName ?? obs.activeApp?.appId ?? obs.activeApp?.title ?? "unknown";
}

function stripStaleInFlight(checkpoint: GoalCheckpoint): GoalCheckpoint {
	const { inFlightAction: _omittedInFlight, note: _omittedNote, ...rest } = checkpoint;
	return rest;
}

/**
 * Embodied Device & Game Goal adapter:
 * Observe -> Decide (short act / Fast-Path SubGoal / local action policy / wait watcher) -> Verify -> Yield on human takeover.
 * Never creates coding worktrees, proposals, or repository edits.
 */
export class DeviceGoalAdapter implements GoalAdapter {
	readonly kind = "device";
	private readonly circuitBreaker: FastPathCircuitBreaker;
	private readonly fastCallsByGoal = new Map<string, number>();
	private readonly fastPathRunner: FastPathRunner;
	private readonly port: () => DeviceGoalPort | undefined;

	constructor(port: () => DeviceGoalPort | undefined, options?: DeviceGoalAdapterOptions) {
		this.port = port;
		this.circuitBreaker = options?.circuitBreaker ?? new FastPathCircuitBreaker();
		const decisionClient =
			options?.decisionClient ??
			new PluginDecisionClient({
				models: options?.decisionModels ?? UNCONFIGURED_FAST_DECISION_MODELS,
			});
		this.fastPathRunner =
			options?.fastPathRunner ??
			new FastPathRunner({ circuitBreaker: this.circuitBreaker, decisionClient });
	}

	async executeStep(context: GoalStepContext): Promise<GoalStepOutcome> {
		const stepStartedAtMs = Date.now();
		const devicePort = this.port();
		const targetId = context.goal.targetId;
		if (devicePort === undefined) {
			return {
				kind: "needs_attention",
				modelTurnUsed: false,
				reason: "device_control_unavailable",
			};
		}
		if (targetId !== null && !(await devicePort.hasTarget(targetId))) {
			return {
				kind: "needs_attention",
				modelTurnUsed: false,
				reason: `device_target_offline:${targetId}`,
			};
		}

		let initialObs: DeviceGoalObservationResult | undefined;
		let observationSummary = "No target bound.";
		let frameHash: string | undefined;
		let currentAppId: string | undefined;
		let lastMediaId: string | undefined;
		let processChangedWarning: string | undefined;
		let visionInstruction: string | undefined;
		let stagnantScreenGuidance: string | undefined;
		let turnImages: readonly GoalTurnImage[] | undefined;
		let stagnantCount = context.goal.usage.stagnantObservations;

		if (targetId !== null) {
			const observeStartedAtMs = Date.now();
			const obs = await devicePort.observe(
				targetId,
				context.signal,
				context.goal.durableConversationId,
			);
			initialObs = obs;
			frameHash = computeObservationFingerprint(obs);
			currentAppId = resolveActiveAppId(obs);
			lastMediaId = obs.mediaId;
			const frameUnavailable = obs.frameUnavailableReason !== undefined || obs.frame === undefined;
			const unavailableReason = obs.frameUnavailableReason ?? "frame_missing";
			context.traceStep?.({
				durationMs: Math.max(0, Date.now() - observeStartedAtMs),
				...(frameUnavailable ? { errorCode: unavailableReason } : {}),
				kind: "observe",
				ok: !frameUnavailable,
				...(frameHash === undefined ? {} : { screenshotRef: frameHash }),
				source: "planner",
				summary: `Planner observed ${currentAppId} (${obs.candidates?.length ?? 0} candidates)`,
			});

			if (frameUnavailable) {
				stagnantCount += 1;
				if (context.goal.stopPolicy.autoRecover?.enabled === true) {
					const reason = `frame_unavailable:${unavailableReason}`;
					return {
						checkpoint: {
							...context.goal.checkpoint,
							lastActiveApp: currentAppId,
							lastFrameHash: frameHash,
							lastReason: reason,
							sideEffectPending: false,
							updatedAt: new Date().toISOString(),
						},
						kind: "needs_attention",
						modelTurnUsed: false,
						reason,
						stagnantObservations: stagnantCount,
					};
				}
				if (stagnantCount >= MAX_FRAME_UNAVAILABLE_OBSERVATIONS) {
					const reason = `frame_unavailable:${unavailableReason}`;
					return {
						checkpoint: {
							...context.goal.checkpoint,
							lastActiveApp: currentAppId,
							lastFrameHash: frameHash,
							lastReason: reason,
							sideEffectPending: false,
							updatedAt: new Date().toISOString(),
						},
						kind: "needs_attention",
						reason,
						stagnantObservations: stagnantCount,
					};
				}
			} else if (
				context.goal.checkpoint.lastFrameHash !== undefined &&
				context.goal.checkpoint.lastFrameHash === frameHash
			) {
				stagnantCount += 1;
				if (stagnantCount >= MAX_STAGNANT_OBSERVATIONS) {
					return {
						checkpoint: {
							...context.goal.checkpoint,
							lastActiveApp: currentAppId,
							lastFrameHash: frameHash,
							...(lastMediaId === undefined ? {} : { lastMediaId }),
							lastReason: "stagnant_screen_detected",
							sideEffectPending: false,
							updatedAt: new Date().toISOString(),
						},
						kind: "needs_attention",
						reason: `stagnant_screen_detected:${stagnantCount}`,
						stagnantObservations: stagnantCount,
					};
				}
			} else {
				stagnantCount = 0;
			}

			if (stagnantCount >= 1 && frameHash !== undefined) {
				stagnantScreenGuidance = `[STAGNANT_SCREEN_WARNING: stagnantCount=${stagnantCount}] Screen did not visually change after the last step. Check the previous action marker on the screenshot, zoom in with device_observe({ roi }) or adjust coordinates/gesture type (e.g. touch swipe vs pointer path with holdStartMs) instead of repeating the same coordinates or running pixel-histogram shell scripts.`;
			}

			const previousAppId = context.goal.checkpoint.lastActiveApp;
			if (previousAppId !== undefined && previousAppId !== currentAppId) {
				processChangedWarning = `[PROCESS_CHANGED: previous=${previousAppId} -> current=${currentAppId}] Foreground app changed; verify whether the target app exited or crashed before acting.`;
			}

			const appTitle = obs.activeApp?.title ?? obs.activeApp?.packageName ?? "unknown";
			observationSummary = [
				`target=${targetId}`,
				`app="${appTitle}"`,
				`resolution=${obs.resolution.width}x${obs.resolution.height}`,
				`uiTreeChars=${obs.compactTree?.length ?? 0}`,
				...(lastMediaId === undefined ? [] : [`mediaId=${lastMediaId}`]),
				...(frameUnavailable ? [`frameUnavailableReason=${unavailableReason}`] : []),
			].join(", ");

			if (!frameUnavailable && obs.frame !== undefined) {
				turnImages = [{ data: obs.frame.base64Data, mimeType: obs.frame.mimeType }];
				visionInstruction = [
					"A fresh SoM [0, 1000] screenshot of the current screen is attached to this turn. Inspect the attached frame directly before acting.",
					"Use device_act({ observeAfter: true }) to receive the post-action SoM screenshot directly in the same tool call instead of issuing redundant device_observe calls after every action.",
					"Use the [0, 1000] SoM grid lines and intersection labels on the image (never raw image pixel dimensions) to pick targets, and call device_observe({ roi: { x, y, width, height } }) with global [0, 1000] coordinates to zoom in whenever clicking small buttons or tiles.",
					"On Android/Waydroid, use touch swipe (a fast flick) for scrolling and paging, and pointer/touch drag or path with holdStartMs/holdEndMs (or waypoint holdMs) for unit deployment and dragging.",
				].join(" ");
			} else {
				visionInstruction = `WARNING: Live screenshot frame is unavailable (${unavailableReason}). Do NOT assume the app or game is still running; call device_observe to re-check or reply with GOAL_ATTENTION if the target is frozen or exited.`;
			}
		}

		const staleInFlight = context.goal.checkpoint.inFlightAction;
		const recoveryUnknownInflight =
			context.goal.checkpoint.recovery?.lastClassification === "recoverable_unknown_inflight" ||
			context.goal.checkpoint.lastReason?.startsWith("unknown_action_outcome") === true;
		const unknownInFlightWarning =
			staleInFlight?.lastActionOutcome === "unknown_inflight"
				? `[UNKNOWN_INFLIGHT_ACTION: seq=${staleInFlight.lastDispatchedSeq}, digest="${staleInFlight.lastActionDigest}"] Previous fast-path action outcome was unknown before restart/interruption; inspect the attached live screenshot carefully to verify whether it already took effect before repeating any mutating click or submit.`
				: recoveryUnknownInflight
					? `[UNKNOWN_INFLIGHT_ACTION: outcome unknown] The previous action outcome was unknown and the screen was just re-observed. Inspect the attached live screenshot carefully to verify whether it already took effect before repeating any mutating click or submit.`
					: undefined;
		const fastPathNoteContext = context.goal.checkpoint.note
			? `Previous fast-path diagnostic: ${context.goal.checkpoint.note}`
			: undefined;
		const steerBlock =
			context.pendingMessages.length === 0
				? ""
				: `\nUser guidance:\n${context.pendingMessages.map((m) => `- ${m}`).join("\n")}`;
		const wakeupBlock =
			context.pendingWakeups === undefined || context.pendingWakeups.length === 0
				? ""
				: `\nWakeup events since last step:\n${context.pendingWakeups.map((w) => `- ${w}`).join("\n")}`;
		const constraintsBlock =
			context.goal.constraints.length === 0
				? ""
				: `\nConstraints:\n${context.goal.constraints.map((c) => `- ${c}`).join("\n")}`;
		const fastPathHint =
			targetId !== null &&
			isFastPathDeviceGoalPort(devicePort) &&
			(await this.fastPathRunner.isConfigured())
				? `- "GOAL_FAST_SUBGOAL: <json>" to delegate a multi-step visual UI sub-goal (>=4 dynamic steps) to the bounded fast-path runner with JSON {"objective":"...","completionCriteria":"...","estimatedDynamicSteps":4,"textSlots":{},"preApprovedRiskTags":[],"preflightSteps":[]},`
				: undefined;

		const prompt = [
			`You are operating a Tsukaima Device Goal (id=${context.goal.id}, target=${targetId ?? "none"}).`,
			`Follow the operational loop: observe -> act (short micro-macro, fast-path subgoal, or local action policy) -> verify -> wait on watcher -> yield on human takeover.`,
			`Do NOT treat this as a coding repository task.`,
			`Objective: ${context.goal.objective}`,
			`Stage: ${context.goal.stage}`,
			`Observation: ${observationSummary}`,
			...(unknownInFlightWarning === undefined ? [] : [unknownInFlightWarning]),
			...(fastPathNoteContext === undefined ? [] : [fastPathNoteContext]),
			...(processChangedWarning === undefined ? [] : [processChangedWarning]),
			...(visionInstruction === undefined ? [] : [visionInstruction]),
			...(stagnantScreenGuidance === undefined ? [] : [stagnantScreenGuidance]),
			`Budget usage: turns=${context.goal.usage.modelTurns + 1}/${context.goal.budget.maxModelTurns}, actions=${context.goal.usage.actions}/${context.goal.budget.maxActions}`,
			constraintsBlock,
			wakeupBlock,
			steerBlock,
			...goalNotebookPromptLines(context),
			`Prefix your reply with:`,
			`- "GOAL_DONE:" when the objective is achieved,`,
			`- "GOAL_WAIT:" when waiting for a watcher or external event,`,
			`- "GOAL_ATTENTION:" when human takeover, verification, or help is needed,`,
			...(fastPathHint === undefined ? [] : [fastPathHint]),
			`- "GOAL_CONTINUE:" to proceed to the next bounded step.`,
			`When registering a device_watch watcher for this Goal, pass goalId="${context.goal.id}" so its trigger wakes this Goal.`,
		]
			.filter((part) => part.length > 0)
			.join("\n");

		const mainTurnStartMs = performance.now();
		const reply = await context.runModelTurn(
			prompt,
			turnImages === undefined ? undefined : { images: turnImages },
		);
		this.circuitBreaker.recordMainLlmLatency(Math.max(1, performance.now() - mainTurnStartMs));

		const text = reply.text.trim();
		const checkpoint: GoalCheckpoint = {
			...stripStaleInFlight(context.goal.checkpoint),
			...(currentAppId === undefined ? {} : { lastActiveApp: currentAppId }),
			...(frameHash === undefined ? {} : { lastFrameHash: frameHash }),
			...(lastMediaId === undefined ? {} : { lastMediaId }),
			lastReason: text.slice(0, 256),
			sideEffectPending: false,
			updatedAt: new Date().toISOString(),
		};

		if (text.startsWith("GOAL_FAST_SUBGOAL:")) {
			return this.executeFastSubGoal({
				baseCheckpoint: checkpoint,
				context,
				devicePort,
				initialObs,
				rawJsonText: text.slice("GOAL_FAST_SUBGOAL:".length).trim(),
				stepStartedAtMs,
				targetId,
			});
		}
		if (text.startsWith("GOAL_DONE:")) {
			return {
				actionsDelta: 1,
				checkpoint,
				kind: "complete",
				summary: text.slice("GOAL_DONE:".length).trim() || text,
			};
		}
		if (text.startsWith("GOAL_ATTENTION:")) {
			return {
				actionsDelta: 1,
				checkpoint,
				kind: "needs_attention",
				reason: text.slice("GOAL_ATTENTION:".length).trim() || text,
				stagnantObservations: stagnantCount,
			};
		}
		if (text.startsWith("GOAL_WAIT:")) {
			return {
				actionsDelta: 1,
				checkpoint,
				kind: "wait",
				reason: text.slice("GOAL_WAIT:".length).trim() || "waiting_for_watcher",
				stage: "waiting",
				stagnantObservations: stagnantCount,
			};
		}
		if (text.startsWith("GOAL_CONTINUE:")) {
			return {
				actionsDelta: 1,
				checkpoint,
				kind: "continue",
				nextRunAfterMs: 500,
				stage: "operating",
				stagnantObservations: stagnantCount,
				summary: text.slice("GOAL_CONTINUE:".length).trim(),
			};
		}
		if (context.goal.stopPolicy.mode === "open_ended") {
			return {
				actionsDelta: 1,
				checkpoint,
				kind: "continue",
				nextRunAfterMs: 1_000,
				stage: "operating",
				stagnantObservations: stagnantCount,
				summary: text.slice(0, 256),
			};
		}
		if ((context.toolCallsThisStep?.() ?? 0) > 0) {
			// The turn issued tool calls and then ended without a verdict, e.g. cut off by the model
			// loop ceiling or trailing narration. That is progress, not completion; only an explicit
			// GOAL_DONE finishes the Goal. A later turn with no tool calls falls through to complete.
			return {
				actionsDelta: 1,
				checkpoint,
				kind: "continue",
				nextRunAfterMs: 500,
				stage: "operating",
				stagnantObservations: stagnantCount,
				summary: text.slice(0, 256) || "turn_ended_without_goal_prefix",
			};
		}
		return {
			actionsDelta: 1,
			checkpoint,
			kind: "complete",
			summary: text.slice(0, 512) || "completed",
		};
	}

	private async executeFastSubGoal(input: {
		readonly baseCheckpoint: GoalCheckpoint;
		readonly context: GoalStepContext;
		readonly devicePort: DeviceGoalPort;
		readonly initialObs: DeviceGoalObservationResult | undefined;
		readonly rawJsonText: string;
		readonly stepStartedAtMs: number;
		readonly targetId: string | null;
	}): Promise<GoalStepOutcome> {
		const {
			baseCheckpoint,
			context,
			devicePort,
			initialObs,
			rawJsonText,
			stepStartedAtMs,
			targetId,
		} = input;
		const bypass = (note: string, summary: string, errorCode: string): GoalStepOutcome => {
			context.traceStep?.({
				durationMs: Math.max(0, Date.now() - stepStartedAtMs),
				errorCode,
				kind: "escalate",
				ok: false,
				source: "fast_path",
				summary,
			});
			return {
				actionsDelta: 1,
				checkpoint: { ...baseCheckpoint, note },
				kind: "continue",
				nextRunAfterMs: 150,
				stage: "operating",
				stagnantObservations: 0,
				summary,
			};
		};

		if (targetId === null || !isFastPathDeviceGoalPort(devicePort)) {
			return bypass(
				"[FAST_PATH_BYPASS: reason=fast_path_port_unavailable]",
				"fast_path:port_unavailable",
				"fast_path_port_unavailable",
			);
		}
		const fenceState = await devicePort.getFenceNegotiationState(targetId, context.signal);
		if (!fenceState.supported) {
			return bypass(
				"[FAST_PATH_BYPASS: reason=target_fence_unsupported]",
				"fast_path:fence_unsupported",
				"target_fence_unsupported",
			);
		}

		let spec: SubGoalSpec;
		try {
			spec = parsePlannerFastSubGoalSpec({
				fenceState,
				goalId: context.goal.id,
				goalVersion: context.goal.version,
				initialObs,
				modelTurns: context.goal.usage.modelTurns,
				rawJsonText,
			});
		} catch (error) {
			const msg = error instanceof Error ? error.message.slice(0, 240) : "invalid_json";
			return bypass(
				`[FAST_PATH_INVALID_SPEC: ${msg}]`,
				"fast_path:invalid_subgoal_spec",
				"invalid_subgoal_spec",
			);
		}

		const fastCallsUsed = this.fastCallsByGoal.get(context.goal.id) ?? 0;
		const fastResult = await this.fastPathRunner.runSubGoal({
			baseCheckpoint,
			budget: context.goal.budget,
			currentUsage: { ...context.goal.usage, actions: context.goal.usage.actions + 1 },
			durableConversationId: context.goal.durableConversationId,
			fastCallsUsedInGoal: fastCallsUsed,
			persistCheckpoint: context.persistCheckpoint,
			port: devicePort,
			signal: context.signal,
			spec,
			stepStartedAtMs,
			targetId,
			trace: context.traceStep,
		});
		this.fastCallsByGoal.set(context.goal.id, fastCallsUsed + fastResult.fastCallsMade);
		return mapFastPathRunToGoalOutcome(fastResult, context.goal.stopPolicy.pauseOnHumanTakeover);
	}

	async onPause(goal: GoalRecord): Promise<void> {
		const devicePort = this.port();
		if (devicePort === undefined || goal.targetId === null) return;
		await devicePort.stopActionPolicy(goal.targetId, goal.activeExecutionId ?? undefined);
	}

	async onStop(goal: GoalRecord, emergency: boolean): Promise<void> {
		this.fastCallsByGoal.delete(goal.id);
		const devicePort = this.port();
		if (devicePort === undefined) return;
		if (emergency) {
			await devicePort.emergencyStop(goal.targetId ?? undefined);
			return;
		}
		if (goal.targetId !== null) {
			await devicePort.stopActionPolicy(goal.targetId, goal.activeExecutionId ?? undefined);
		}
	}
}
