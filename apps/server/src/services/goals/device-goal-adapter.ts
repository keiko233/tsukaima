import { ActionReflector } from "./action-reflector.ts";
import { buildDeviceVisionInstruction, evaluateHybridActionRoute } from "./hybrid-action-policy.ts";
import { computeObservationFingerprint } from "./observation-fingerprint.ts";
export { computeObservationFingerprint };
import type {
	DeviceActionPolicyRequest,
	DeviceActionPolicyState,
	DeviceObservationResult,
	GoalCheckpoint,
	GoalRecord,
	ReflexRule,
	SubGoalSpec,
	SurfaceModeState,
} from "@tsukaima/contracts";
import {
	buildDeviceGoalPrompt,
	DeviceGoalCu3Bridge,
	formatUnknownInFlightWarning,
	type DeviceGoalCu3Evaluation,
	type DeviceGoalCu3TelemetryInput,
} from "./device-goal-cu3-bridge.ts";
import {
	isFastPathDeviceGoalPort,
	mapFastPathRunToGoalOutcome,
	parsePlannerFastSubGoalSpec,
} from "./fast-path-port-wiring.ts";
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
import { extractTrailingGoalVerdict } from "./live-device-goal-protocol.ts";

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
	readonly cu3Bridge?: DeviceGoalCu3Bridge | undefined;
	readonly decisionClient?: FastDecisionClient | undefined;
	/** Plugin model API port backing the Fast-Path visual decision client. */
	readonly decisionModels?: FastDecisionModelPort | undefined;
	readonly fastPathRunner?: FastPathRunner | undefined;
}

const MAX_STAGNANT_OBSERVATIONS = 3;
const MAX_FRAME_UNAVAILABLE_OBSERVATIONS = 2;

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
	private readonly cu3Bridge: DeviceGoalCu3Bridge;
	private readonly fastCallsByGoal = new Map<string, number>();
	private readonly fastPathRunner: FastPathRunner;
	private readonly reflector = new ActionReflector();
	private readonly port: () => DeviceGoalPort | undefined;

	constructor(port: () => DeviceGoalPort | undefined, options?: DeviceGoalAdapterOptions) {
		this.port = port;
		this.circuitBreaker = options?.circuitBreaker ?? new FastPathCircuitBreaker();
		this.cu3Bridge = options?.cu3Bridge ?? new DeviceGoalCu3Bridge();
		const decisionClient =
			options?.decisionClient ??
			new PluginDecisionClient({
				models: options?.decisionModels ?? UNCONFIGURED_FAST_DECISION_MODELS,
			});
		this.fastPathRunner =
			options?.fastPathRunner ??
			new FastPathRunner({ circuitBreaker: this.circuitBreaker, decisionClient });
	}

	registerGoalReflexRule(goalId: string, targetId: string, rule: ReflexRule): void {
		this.cu3Bridge.registerGoalReflexRule(goalId, targetId, rule);
	}

	evaluateStepTelemetry(input: DeviceGoalCu3TelemetryInput): DeviceGoalCu3Evaluation {
		return this.cu3Bridge.evaluateStepTelemetry(input);
	}

	getSurfaceModeState(goalId: string, targetId: string): SurfaceModeState | undefined {
		return this.cu3Bridge.getModeState(goalId, targetId);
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
		let cu3Evaluation: DeviceGoalCu3Evaluation | undefined;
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

			const attentionCheckpoint = (reason: string): GoalCheckpoint => ({
				...context.goal.checkpoint,
				lastActiveApp: currentAppId,
				lastFrameHash: frameHash,
				...(lastMediaId === undefined ? {} : { lastMediaId }),
				lastReason: reason,
				sideEffectPending: false,
				updatedAt: new Date().toISOString(),
			});
			if (frameUnavailable) {
				stagnantCount += 1;
				const autoRecover = context.goal.stopPolicy.autoRecover?.enabled === true;
				if (autoRecover || stagnantCount >= MAX_FRAME_UNAVAILABLE_OBSERVATIONS) {
					const reason = `frame_unavailable:${unavailableReason}`;
					return {
						checkpoint: attentionCheckpoint(reason),
						kind: "needs_attention",
						...(autoRecover ? { modelTurnUsed: false } : {}),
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
						checkpoint: attentionCheckpoint("stagnant_screen_detected"),
						kind: "needs_attention",
						reason: `stagnant_screen_detected:${stagnantCount}`,
						stagnantObservations: stagnantCount,
					};
				}
			} else {
				stagnantCount = 0;
			}

			const previousAppId = context.goal.checkpoint.lastActiveApp;
			if (previousAppId !== undefined && previousAppId !== currentAppId) {
				processChangedWarning = `[PROCESS_CHANGED: previous=${previousAppId} -> current=${currentAppId}] Foreground app changed; verify whether the target app exited or crashed before acting.`;
			}

			const hasExecCapability = !targetId.startsWith("android:");
			if (frameHash !== undefined) {
				const reflection = this.reflector.recordAndAssess({
					activeApp: currentAppId,
					frameHash,
					goalId: context.goal.id,
					hasExecCapability,
					previousApp: previousAppId,
					stagnantCount,
				});
				stagnantScreenGuidance = reflection.guidance;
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

			const routeDecision = evaluateHybridActionRoute({
				activeAppPackage: obs.activeApp?.packageName,
				activeAppTitle: obs.activeApp?.title,
				hasExecCapability,
				objective: context.goal.objective,
				stagnantCount,
			});
			if (!frameUnavailable && obs.frame !== undefined) {
				turnImages = [{ data: obs.frame.base64Data, mimeType: obs.frame.mimeType }];
			}
			visionInstruction = buildDeviceVisionInstruction({
				frameAvailable: !frameUnavailable && obs.frame !== undefined,
				routeDecision,
				unavailableReason,
			});
			cu3Evaluation = this.cu3Bridge.evaluateStepTelemetry({
				actionsCount: context.goal.usage.actions,
				currentAppId,
				...(frameHash === undefined ? {} : { frameHash }),
				goalId: context.goal.id,
				hasPendingUrgentEvent: (context.pendingWakeups?.length ?? 0) > 0,
				obs,
				targetId,
			});
		}

		const unknownInFlightWarning = formatUnknownInFlightWarning(context.goal.checkpoint);
		const fastPathNoteContext = context.goal.checkpoint.note
			? `Previous fast-path diagnostic: ${context.goal.checkpoint.note}`
			: undefined;
		const fastPathHint =
			targetId !== null &&
			isFastPathDeviceGoalPort(devicePort) &&
			(await this.fastPathRunner.isConfigured())
				? `- "GOAL_FAST_SUBGOAL: <json>" to delegate a multi-step visual UI sub-goal (>=4 dynamic steps, including 0-candidate direct-coordinate canvases) to the bounded fast-path runner with JSON {"objective":"...","completionCriteria":"...","estimatedDynamicSteps":4,"textSlots":{},"preApprovedRiskTags":[],"preflightSteps":[]},`
				: undefined;

		const prompt = buildDeviceGoalPrompt({
			context,
			cu3StatusLine: cu3Evaluation?.statusLine,
			fastPathHint,
			fastPathNoteContext,
			observationSummary,
			processChangedWarning,
			stagnantScreenGuidance,
			targetId,
			unknownInFlightWarning,
			visionInstruction,
		});

		const mainTurnStartMs = performance.now();
		const reply = await context.runModelTurn(
			prompt,
			turnImages === undefined ? undefined : { images: turnImages },
		);
		this.circuitBreaker.recordMainLlmLatency(Math.max(1, performance.now() - mainTurnStartMs));

		const rawText = reply.text.trim();
		const text = extractTrailingGoalVerdict(rawText) ?? rawText;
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
				nextRunAfterMs: cu3Evaluation?.cadence.observationIntervalMs ?? 500,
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
				nextRunAfterMs: cu3Evaluation?.cadence.observationIntervalMs ?? 1_000,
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
				nextRunAfterMs: cu3Evaluation?.cadence.observationIntervalMs ?? 500,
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
		this.cu3Bridge.clearGoal(goal.id);
		this.fastCallsByGoal.delete(goal.id);
		this.reflector.clearGoal(goal.id);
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
