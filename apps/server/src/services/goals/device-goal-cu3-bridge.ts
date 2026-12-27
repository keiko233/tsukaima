import {
	SurfaceTelemetrySnapshotSchema,
	type DeviceObservationResult,
	type ReflexRule,
	type SurfaceControlMode,
	type SurfaceModeState,
	type SurfaceTelemetrySnapshot,
} from "@tsukaima/contracts";
import type { GoalStepContext } from "./goal-adapter.ts";
import { goalNotebookPromptLines } from "./goal-notebook-prompt.ts";
import {
	RealtimeCadenceController,
	type RealtimeCadenceDecision,
} from "./realtime-cadence-controller.ts";
import {
	ReflexRuleEngine,
	type ReflexEvaluationResult,
	type ReflexFrameSample,
} from "./reflex-rule-engine.ts";
import { SurfaceControlModeFsm } from "./surface-control-mode.ts";

const DYNAMIC_CANVAS_FRAME_DELTA_RATIO = 0.15;

interface GoalPlaneCu3Entry {
	frameSeq: number;
	readonly fsm: SurfaceControlModeFsm;
	lastA11yCount?: number | undefined;
	lastActionsCount: number;
	lastBaselineFrameDeltaRatio: number;
	lastFrameHash?: string | undefined;
	lastTimestampMonoMs: number;
	readonly reflexEngine: ReflexRuleEngine;
}

export interface DeviceGoalCu3TelemetryInput {
	readonly actionsCount: number;
	readonly borderLumaMean?: number | undefined;
	readonly currentAppId: string;
	readonly frameHash?: string | undefined;
	readonly goalId: string;
	readonly hasPendingUrgentEvent?: boolean | undefined;
	readonly nowMonoMs?: number | undefined;
	readonly obs: DeviceObservationResult;
	readonly roiMetricsByRuleId?: Readonly<Record<string, number>> | undefined;
	readonly targetId: string;
}

export interface DeviceGoalCu3Evaluation {
	readonly cadence: RealtimeCadenceDecision;
	readonly mode: SurfaceControlMode;
	readonly modeState: SurfaceModeState;
	readonly reflex?: ReflexEvaluationResult | undefined;
	readonly statusLine: string;
	readonly telemetry: SurfaceTelemetrySnapshot;
}

function makeGoalPlaneKey(goalId: string, targetId: string): string {
	return `${goalId}\u0000${targetId}`;
}

function deriveSurfaceEpoch(currentAppId: string): string {
	const normalized = currentAppId.trim() || "unknown";
	return `app:${normalized}`;
}

function resolveA11yInteractiveNodeCount(obs: DeviceObservationResult): number {
	return obs.candidates?.length ?? obs.uiNodes?.filter((node) => node.interactive).length ?? 0;
}

export function formatSurfaceControlModeLine(evaluation: DeviceGoalCu3Evaluation): string {
	const vetoAttr =
		evaluation.reflex?.vetoReason === undefined
			? ""
			: ` reflexVeto="${evaluation.reflex.vetoReason}"`;
	return `<surface-control-mode mode="${evaluation.mode}" cadenceMs="${evaluation.cadence.observationIntervalMs}"${vetoAttr} />`;
}

/**
 * Connects CU 3.0 SurfaceControlModeFsm, RealtimeCadenceController, and ReflexRuleEngine
 * per `(goalId, planeId = targetId)` using strictly application-agnostic runtime telemetry.
 */
export class DeviceGoalCu3Bridge {
	private readonly cadenceController: RealtimeCadenceController;
	private readonly entries = new Map<string, GoalPlaneCu3Entry>();
	private readonly nowMono: () => number;

	constructor(options?: {
		readonly cadenceController?: RealtimeCadenceController | undefined;
		readonly nowMono?: (() => number) | undefined;
	}) {
		this.cadenceController = options?.cadenceController ?? new RealtimeCadenceController();
		this.nowMono = options?.nowMono ?? (() => performance.now());
	}

	private getOrCreateEntry(
		goalId: string,
		targetId: string,
		surfaceEpoch: string,
		initialTimestampMonoMs: number,
	): GoalPlaneCu3Entry {
		const key = makeGoalPlaneKey(goalId, targetId);
		const existing = this.entries.get(key);
		if (existing !== undefined) return existing;
		const created: GoalPlaneCu3Entry = {
			frameSeq: 0,
			fsm: new SurfaceControlModeFsm({
				planeId: targetId,
				surfaceEpoch,
				updatedAtMonoMs: initialTimestampMonoMs,
			}),
			lastActionsCount: 0,
			lastBaselineFrameDeltaRatio: 0,
			lastTimestampMonoMs: initialTimestampMonoMs,
			reflexEngine: new ReflexRuleEngine({ planeId: targetId }),
		};
		this.entries.set(key, created);
		return created;
	}

	registerGoalReflexRule(goalId: string, targetId: string, rule: ReflexRule): void {
		const nowMonoMs = Math.max(0, Math.trunc(this.nowMono()));
		const entry = this.getOrCreateEntry(goalId, targetId, rule.surfaceEpoch, nowMonoMs);
		entry.reflexEngine.registerRule(rule);
		if (entry.fsm.getState().surfaceEpoch === rule.surfaceEpoch) {
			const ts = Math.max(entry.lastTimestampMonoMs, nowMonoMs);
			entry.lastTimestampMonoMs = ts;
			entry.fsm.escalateForCapabilityDemand("reflex_rule", rule.surfaceEpoch, ts);
		}
	}

	evaluateReflexFrame(
		goalId: string,
		targetId: string,
		sample: ReflexFrameSample,
		nowMonoMs?: number,
	): ReflexEvaluationResult | undefined {
		const entry = this.entries.get(makeGoalPlaneKey(goalId, targetId));
		if (entry === undefined) return undefined;
		return entry.reflexEngine.evaluateFrame(sample, nowMonoMs ?? this.nowMono());
	}

	getModeState(goalId: string, targetId: string): SurfaceModeState | undefined {
		return this.entries.get(makeGoalPlaneKey(goalId, targetId))?.fsm.getState();
	}

	evaluateStepTelemetry(input: DeviceGoalCu3TelemetryInput): DeviceGoalCu3Evaluation {
		const surfaceEpoch = deriveSurfaceEpoch(input.currentAppId);
		const rawNow = Math.max(0, Math.trunc(input.nowMonoMs ?? this.nowMono()));
		const entry = this.getOrCreateEntry(input.goalId, input.targetId, surfaceEpoch, rawNow);
		const timestampMonoMs = Math.max(entry.lastTimestampMonoMs + 1, rawNow);
		entry.lastTimestampMonoMs = timestampMonoMs;

		const a11yInteractiveNodeCount = resolveA11yInteractiveNodeCount(input.obs);
		const hasValidFrame =
			input.obs.frameUnavailableReason === undefined && input.obs.frame !== undefined;
		const hasRawGraphicsSurface = hasValidFrame && a11yInteractiveNodeCount === 0;
		const opaqueSurfaceCoverageRatio = hasRawGraphicsSurface ? 1.0 : 0;

		const frameChanged =
			input.frameHash !== undefined &&
			entry.lastFrameHash !== undefined &&
			entry.lastFrameHash !== input.frameHash;
		const actedSinceLastStep = input.actionsCount > entry.lastActionsCount;
		const frameDeltaRatio = frameChanged ? DYNAMIC_CANVAS_FRAME_DELTA_RATIO : 0;
		const baselineFrameDeltaRatio = actedSinceLastStep
			? entry.lastBaselineFrameDeltaRatio
			: frameDeltaRatio;
		const postInputFrameDeltaRatio = actedSinceLastStep ? frameDeltaRatio : 0;
		const inputTriggeredVisualDelta = actedSinceLastStep && frameChanged;
		const deltaA11yNodesAfterInput =
			entry.lastA11yCount === undefined
				? 0
				: Math.abs(a11yInteractiveNodeCount - entry.lastA11yCount);

		const telemetry = SurfaceTelemetrySnapshotSchema.parse({
			a11yInteractiveNodeCount,
			baselineFrameDeltaRatio,
			deltaA11yNodesAfterInput,
			frameDeltaRatio,
			hasRawGraphicsSurface,
			inputTriggeredVisualDelta,
			opaqueSurfaceCoverageRatio,
			osKind: input.targetId.startsWith("android:") ? "android" : "linux",
			planeId: input.targetId,
			postInputFrameDeltaRatio,
			surfaceEpoch,
			timestampMonoMs,
		});

		const modeState = entry.fsm.evaluate({ telemetry });
		const cadence = this.cadenceController.resolveCadence(
			modeState.effectiveMode,
			frameDeltaRatio,
			input.hasPendingUrgentEvent === true,
		);

		entry.frameSeq = Math.max(entry.frameSeq + 1, input.obs.frameSeq ?? 0);
		const reflex = entry.reflexEngine.evaluateFrame(
			{
				borderLumaMean: input.borderLumaMean ?? Number.NaN,
				capturedAtMonoMs: timestampMonoMs,
				frameDeltaRatio,
				frameSeq: entry.frameSeq,
				planeId: input.targetId,
				roiMetricsByRuleId: input.roiMetricsByRuleId ?? {},
				surfaceEpoch,
			},
			timestampMonoMs,
		);

		entry.lastA11yCount = a11yInteractiveNodeCount;
		entry.lastActionsCount = input.actionsCount;
		if (!actedSinceLastStep) {
			entry.lastBaselineFrameDeltaRatio = frameDeltaRatio;
		}
		if (input.frameHash !== undefined) {
			entry.lastFrameHash = input.frameHash;
		}

		const partial: DeviceGoalCu3Evaluation = {
			cadence,
			mode: modeState.effectiveMode,
			modeState,
			reflex,
			statusLine: "",
			telemetry,
		};
		return { ...partial, statusLine: formatSurfaceControlModeLine(partial) };
	}

	clearGoal(goalId: string): void {
		const prefix = `${goalId}\u0000`;
		for (const key of this.entries.keys()) {
			if (key.startsWith(prefix)) this.entries.delete(key);
		}
	}
}

export interface BuildDeviceGoalPromptInput {
	readonly context: GoalStepContext;
	readonly cu3StatusLine?: string | undefined;
	readonly fastPathHint?: string | undefined;
	readonly fastPathNoteContext?: string | undefined;
	readonly observationSummary: string;
	readonly processChangedWarning?: string | undefined;
	readonly stagnantScreenGuidance?: string | undefined;
	readonly targetId: string | null;
	readonly unknownInFlightWarning?: string | undefined;
	readonly visionInstruction?: string | undefined;
}

export function formatUnknownInFlightWarning(checkpoint: {
	readonly inFlightAction?:
		| {
				readonly lastActionDigest: string;
				readonly lastActionOutcome: string;
				readonly lastDispatchedSeq: number;
		  }
		| undefined;
	readonly lastReason?: string | undefined;
	readonly recovery?: { readonly lastClassification?: string | undefined } | undefined;
}): string | undefined {
	if (checkpoint.inFlightAction?.lastActionOutcome === "unknown_inflight") {
		const inf = checkpoint.inFlightAction;
		return `[UNKNOWN_INFLIGHT_ACTION: seq=${inf.lastDispatchedSeq}, digest="${inf.lastActionDigest}"] Previous fast-path action outcome was unknown before restart/interruption; inspect the attached live screenshot carefully to verify whether it already took effect before repeating any mutating click or submit.`;
	}
	const recoveryUnknown =
		checkpoint.recovery?.lastClassification === "recoverable_unknown_inflight" ||
		checkpoint.lastReason?.startsWith("unknown_action_outcome") === true;
	return recoveryUnknown
		? `[UNKNOWN_INFLIGHT_ACTION: outcome unknown] The previous action outcome was unknown and the screen was just re-observed. Inspect the attached live screenshot carefully to verify whether it already took effect before repeating any mutating click or submit.`
		: undefined;
}

export function buildDeviceGoalPrompt(input: BuildDeviceGoalPromptInput): string {
	const { context, targetId } = input;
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

	return [
		`You are operating a Tsukaima Device Goal (id=${context.goal.id}, target=${targetId ?? "none"}).`,
		`Follow the operational loop: observe -> act (short micro-macro, fast-path subgoal, or local action policy) -> verify -> wait on watcher -> yield on human takeover.`,
		`Do NOT treat this as a coding repository task.`,
		`Objective: ${context.goal.objective}`,
		`Stage: ${context.goal.stage}`,
		`Observation: ${input.observationSummary}`,
		...(input.cu3StatusLine === undefined ? [] : [input.cu3StatusLine]),
		...(input.unknownInFlightWarning === undefined ? [] : [input.unknownInFlightWarning]),
		...(input.fastPathNoteContext === undefined ? [] : [input.fastPathNoteContext]),
		...(input.processChangedWarning === undefined ? [] : [input.processChangedWarning]),
		...(input.visionInstruction === undefined ? [] : [input.visionInstruction]),
		...(input.stagnantScreenGuidance === undefined ? [] : [input.stagnantScreenGuidance]),
		`When a drag-and-drop gesture causes the viewport or camera perspective to tilt, pan, or zoom mid-drag (or requires a post-drop directional orientation swipe), prefer device_servo_drag over static pre-drag coordinates.`,
		`Budget usage: turns=${context.goal.usage.modelTurns + 1}/${context.goal.budget.maxModelTurns}, actions=${context.goal.usage.actions}/${context.goal.budget.maxActions}`,
		constraintsBlock,
		wakeupBlock,
		steerBlock,
		...goalNotebookPromptLines(context),
		`Prefix your reply with:`,
		`- "GOAL_DONE:" when the objective is achieved,`,
		`- "GOAL_WAIT:" when waiting for a watcher or external event,`,
		`- "GOAL_ATTENTION:" when human takeover, verification, or help is needed,`,
		...(input.fastPathHint === undefined ? [] : [input.fastPathHint]),
		`- "GOAL_CONTINUE:" to proceed to the next bounded step.`,
		`When registering a device_watch watcher for this Goal, pass goalId="${context.goal.id}" so its trigger wakes this Goal.`,
	]
		.filter((part) => part.length > 0)
		.join("\n");
}
