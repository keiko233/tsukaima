import {
	FastActuatorVerdictSchema,
	type ActionChunk,
	type FastActuatorVerdict,
	type SubGoalSpec,
} from "@tsukaima/contracts";
import { ActionAgeGate } from "../realtime/action-age-gate.ts";
import {
	buildFastActuatorMessages,
	compileFastActuatorVerdictToChunk,
	estimateActuatorInputTokens,
	FAST_ACTUATOR_MAX_OUTPUT_TOKENS,
	FAST_ACTUATOR_SYSTEM_PROMPT,
	formatActuatorActionDescription,
	isEnterChord,
	selectActuatorFrameBytes,
	type FastActuatorStepRequest,
} from "./fast-actuator-compiler.ts";
import type { FastDecisionCallOptions, FastDecisionModelPort } from "./fast-decision-client.ts";
import { extractJsonObject } from "./fast-decision-questions.ts";
import type { FastPathObservation } from "./fast-path-port-wiring.ts";
import { resolveFocusedAppId } from "./som-prompt-builder.ts";

export {
	buildFastActuatorMessages,
	compileFastActuatorVerdictToChunk,
	estimateActuatorInputTokens,
	FAST_ACTUATOR_MAX_OUTPUT_TOKENS,
	FAST_ACTUATOR_SYSTEM_PROMPT,
	formatActuatorActionDescription,
	isEnterChord,
	selectActuatorFrameBytes,
	type FastActuatorStepRequest,
};

export const DEFAULT_MAX_ACTION_AGE_MS = 2_500;

export interface FastActuatorVerdictResult {
	readonly inputTokens: number;
	readonly latencyMs: number;
	readonly outputTokens?: number | undefined;
	readonly verdict: FastActuatorVerdict;
}

export type FastActuatorLaneOutcome =
	| {
			readonly actionDescription: string;
			readonly chosenOptionId: string;
			readonly chunk: ActionChunk;
			readonly digest: string;
			readonly inputTokens: number;
			readonly isEnterAction: boolean;
			readonly kind: "chunk";
			readonly latencyMs: number;
			readonly outputTokens?: number | undefined;
			readonly verdict: FastActuatorVerdict;
	  }
	| {
			readonly inputTokens: number;
			readonly kind: "done" | "stuck";
			readonly latencyMs: number;
			readonly outputTokens?: number | undefined;
			readonly verdict: FastActuatorVerdict;
	  }
	| {
			readonly inputTokens: number;
			readonly kind: "escalate";
			readonly latencyMs: number;
			readonly outputTokens?: number | undefined;
			readonly reason: string;
			readonly verdict: FastActuatorVerdict;
	  }
	| {
			readonly ageMs: number;
			readonly inputTokens: number;
			readonly kind: "stale_age";
			readonly latencyMs: number;
			readonly outputTokens?: number | undefined;
			readonly verdict: FastActuatorVerdict;
	  };

export function parseFastActuatorVerdict(text: string): FastActuatorVerdict | undefined {
	const json = extractJsonObject(text);
	if (json === undefined) return undefined;
	let raw: unknown;
	try {
		raw = JSON.parse(json);
	} catch {
		return undefined;
	}
	const parsed = FastActuatorVerdictSchema.safeParse(raw);
	return parsed.success ? parsed.data : undefined;
}

export function buildActuatorStepRequestFromObservation(input: {
	readonly observation: FastPathObservation;
	readonly recentStepDigests: readonly string[];
	readonly spec: SubGoalSpec;
}): { readonly frameBytes: Uint8Array; readonly request: FastActuatorStepRequest } {
	const { observation, recentStepDigests, spec } = input;
	const focusedAppId = resolveFocusedAppId(observation);
	const rawFrameBytes =
		observation.rawJpegBytes !== undefined && observation.rawJpegBytes.byteLength > 0
			? observation.rawJpegBytes
			: undefined;
	const somFrameBytes = observation.frame?.base64Data
		? new Uint8Array(Buffer.from(observation.frame.base64Data, "base64"))
		: undefined;
	const request: FastActuatorStepRequest = {
		availableTextSlotKeys: Object.keys(spec.textSlots),
		completionCriteria: spec.completionCriteria,
		...(focusedAppId === undefined ? {} : { focusedAppId }),
		frameSeq: observation.frameSeq,
		imageMime: observation.imageMime ?? "image/jpeg",
		objective: spec.objective,
		outputId: spec.outputId,
		...(rawFrameBytes === undefined ? {} : { rawFrameBytes }),
		recentStepDigests: recentStepDigests.slice(-3),
		...(somFrameBytes === undefined ? {} : { somFrameBytes }),
	};
	return { frameBytes: selectActuatorFrameBytes(request), request };
}

export interface FastActuatorLaneOptions {
	readonly ageGate?: ActionAgeGate | undefined;
	readonly decideActuatorStep?:
		| ((
				req: FastActuatorStepRequest,
				options: FastDecisionCallOptions,
		  ) => Promise<FastActuatorVerdictResult>)
		| undefined;
	readonly maxActionAgeMs?: number | undefined;
	readonly models?: FastDecisionModelPort | undefined;
	readonly nowMono?: (() => number) | undefined;
}

/**
 * Zero-thinking direct-coordinate fast-actuator lane backed by TORSI live-clock
 * ActionAgeGate checks so stale coordinates are never injected onto moving canvases.
 */
export class FastActuatorLane {
	readonly ageGate: ActionAgeGate;
	private readonly decideStepFn:
		| ((
				req: FastActuatorStepRequest,
				options: FastDecisionCallOptions,
		  ) => Promise<FastActuatorVerdictResult>)
		| undefined;
	private readonly models: FastDecisionModelPort | undefined;
	private readonly nowMono: () => number;

	constructor(options: FastActuatorLaneOptions = {}) {
		this.ageGate =
			options.ageGate ??
			new ActionAgeGate({ maxActionAgeMs: options.maxActionAgeMs ?? DEFAULT_MAX_ACTION_AGE_MS });
		this.decideStepFn = options.decideActuatorStep;
		this.models = options.models;
		this.nowMono = options.nowMono ?? (() => performance.now());
	}

	async decideAndCompile(input: {
		readonly obsCapturedMonoMs: number;
		readonly observation: FastPathObservation;
		readonly recentStepDigests: readonly string[];
		readonly signal: AbortSignal;
		readonly spec: SubGoalSpec;
	}): Promise<FastActuatorLaneOutcome> {
		const { request } = buildActuatorStepRequestFromObservation(input);
		const result = await this.invokeModel(request, {
			signal: input.signal,
			timeoutMs: input.spec.policy.fastApiTimeoutMs,
		});
		const baseTokens = {
			inputTokens: result.inputTokens,
			latencyMs: result.latencyMs,
			...(result.outputTokens === undefined ? {} : { outputTokens: result.outputTokens }),
			verdict: result.verdict,
		};

		const ageDecision = this.ageGate.evaluate(input.obsCapturedMonoMs, this.nowMono());
		if (!ageDecision.allowed) {
			return { ...baseTokens, ageMs: ageDecision.ageMs, kind: "stale_age" };
		}

		const { verdict } = result;
		if (verdict.op === "done") {
			return verdict.conf >= input.spec.policy.doneConfidenceThreshold
				? { ...baseTokens, kind: "done" }
				: { ...baseTokens, kind: "escalate", reason: "actuator_done_low_conf" };
		}
		if (verdict.op === "stuck") return { ...baseTokens, kind: "stuck" };
		if (verdict.op === "escalate") {
			return { ...baseTokens, kind: "escalate", reason: "actuator:escalate" };
		}
		if (verdict.conf < input.spec.policy.sparseConfidenceThreshold) {
			return { ...baseTokens, kind: "escalate", reason: `actuator_low_conf:${verdict.op}` };
		}

		const compiled = compileFastActuatorVerdictToChunk({
			observation: input.observation,
			spec: input.spec,
			verdict,
		});
		if (!compiled.ok) {
			return { ...baseTokens, kind: "escalate", reason: compiled.reason };
		}
		return {
			...baseTokens,
			actionDescription: compiled.actionDescription,
			chosenOptionId: compiled.chosenOptionId,
			chunk: compiled.chunk,
			digest: compiled.digest,
			isEnterAction: compiled.isEnterAction,
			kind: "chunk",
		};
	}

	private async invokeModel(
		request: FastActuatorStepRequest,
		options: FastDecisionCallOptions,
	): Promise<FastActuatorVerdictResult> {
		if (this.decideStepFn !== undefined) return await this.decideStepFn(request, options);
		if (this.models === undefined) {
			throw new Error("FastActuatorLane has no decideActuatorStep or models port configured");
		}
		const target = await Promise.resolve(this.models.resolve()).catch(() => undefined);
		if (target === undefined) {
			throw new Error("No decision.fast model is available for FastActuatorLane");
		}
		const { contextText, frameBytes, messages } = buildFastActuatorMessages(request);
		const timeoutSignal = AbortSignal.timeout(Math.max(1, Math.trunc(options.timeoutMs)));
		const combinedSignal =
			options.signal === undefined
				? timeoutSignal
				: AbortSignal.any([options.signal, timeoutSignal]);
		const startedAt = this.nowMono();
		const completed = await this.models.complete({
			capability: "decision.fast",
			input: frameBytes.byteLength > 0 ? "image" : "text",
			maxTokens: FAST_ACTUATOR_MAX_OUTPUT_TOKENS,
			messages,
			modelId: target.modelId,
			providerId: target.providerId,
			reasoning: "minimal",
			signal: combinedSignal,
			temperature: 0,
		});
		const verdict = parseFastActuatorVerdict(completed.text);
		if (verdict === undefined) {
			throw new Error("Fast actuator model returned invalid compact JSON verdict");
		}
		return {
			inputTokens: estimateActuatorInputTokens(contextText, frameBytes.byteLength > 0),
			latencyMs: Math.max(0, this.nowMono() - startedAt),
			verdict,
		};
	}
}
