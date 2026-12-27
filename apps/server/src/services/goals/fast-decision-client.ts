import {
	DecisionVerdictSchema,
	TargetedRiskVerifyRequestSchema,
	TargetedRiskVerifyVerdictSchema,
	type DecisionFastRequest,
	type DecisionVerdict,
	type ModelRoutingSource,
	type TargetedRiskVerifyRequest,
	type TargetedRiskVerifyVerdict,
} from "@tsukaima/contracts";
import type { PluginModelCompleteRequest, PluginModelCompleteResult } from "@tsukaima/sdk";
import {
	buildFastActuatorMessages,
	estimateActuatorInputTokens,
	FAST_ACTUATOR_MAX_OUTPUT_TOKENS,
	parseFastActuatorVerdict,
	type FastActuatorStepRequest,
	type FastActuatorVerdictResult,
} from "./fast-actuator-lane.ts";
import {
	clamp01,
	estimateInputTokens,
	estimateOutputTokens,
	extractJsonObject,
	FAST_DECISION_MAX_OUTPUT_TOKENS,
	FAST_DECISION_SYSTEM_PROMPT,
	parseActionChoice,
	parseBinaryProb,
	rawDecisionEnvelopeSchema,
	renderQuestions,
	STATIC_FAST_QUESTIONS,
	TARGETED_RISK_QUESTIONS,
	type QuestionSpec,
} from "./fast-decision-questions.ts";

export const FAST_DECISION_INPUT_USD_PER_TOKEN = 0.1 / 1_000_000;

export type FastDecisionErrorKind =
	| "timeout"
	| "rate_limit"
	| "server_error"
	| "network_error"
	| "client_error"
	| "invalid_response"
	| "invalid_choice"
	| "unconfigured";

export class FastDecisionApiError extends Error {
	readonly isTransient: boolean;
	readonly kind: FastDecisionErrorKind;
	readonly latencyMs: number;
	readonly status?: number | undefined;

	constructor(
		kind: FastDecisionErrorKind,
		message: string,
		options?: { readonly latencyMs?: number | undefined; readonly status?: number | undefined },
	) {
		super(message);
		this.name = "FastDecisionApiError";
		this.kind = kind;
		this.latencyMs = Math.max(0, options?.latencyMs ?? 0);
		this.status = options?.status;
		this.isTransient =
			kind === "timeout" ||
			kind === "rate_limit" ||
			kind === "server_error" ||
			kind === "network_error";
	}
}

export interface FastDecisionModelTarget {
	readonly modelId: string;
	readonly providerId: string;
	readonly source?: ModelRoutingSource | undefined;
}

/** Narrow port onto the plugin model API; never the lifecycle or an env-backed HTTP client. */
export interface FastDecisionModelPort {
	complete(request: PluginModelCompleteRequest): Promise<PluginModelCompleteResult>;
	/** Resolves the routed `decision.fast` vision model, or `undefined` when none is usable. */
	resolve(): Promise<FastDecisionModelTarget | undefined> | FastDecisionModelTarget | undefined;
}

export interface FastDecisionCallOptions {
	readonly signal?: AbortSignal | undefined;
	readonly timeoutMs: number;
}

/** Structural contract consumed by the Fast-Path runner; implemented over the plugin model API. */
export interface FastDecisionClient {
	decideActuatorStep?(
		req: FastActuatorStepRequest,
		options: FastDecisionCallOptions,
	): Promise<FastActuatorVerdictResult>;
	decideFastStep(
		req: DecisionFastRequest,
		options: FastDecisionCallOptions,
	): Promise<DecisionVerdict>;
	isConfigured(): boolean | Promise<boolean>;
	/** Resolved model target used by the decision client, when available. */
	resolveModel?():
		| FastDecisionModelTarget
		| undefined
		| Promise<FastDecisionModelTarget | undefined>;
	verifyTargetedRisk(
		req: TargetedRiskVerifyRequest,
		options: FastDecisionCallOptions,
	): Promise<TargetedRiskVerifyVerdict>;
}

/** Port used when no plugin model API is wired in; the Fast-Path then reports itself unconfigured. */
export const UNCONFIGURED_FAST_DECISION_MODELS: FastDecisionModelPort = {
	complete: () => Promise.reject(new FastDecisionApiError("unconfigured", "No model API wired")),
	resolve: () => undefined,
};

function classifyModelError(error: unknown): FastDecisionErrorKind {
	const message = error instanceof Error ? error.message : String(error);
	if (/\b429\b|rate.?limit|too many requests/iu.test(message)) return "rate_limit";
	if (/\b5\d\d\b|overloaded|unavailable/iu.test(message)) return "server_error";
	if (/\b4\d\d\b|not found|unsupported|invalid/iu.test(message)) return "client_error";
	return "network_error";
}

export interface PluginDecisionClientOptions {
	readonly models: FastDecisionModelPort;
}

/**
 * Fast-Path visual decision client. Every call goes through the host plugin model API
 * (`completeModel`) against the model routed for the `decision.fast` role with
 * `reasoning: "minimal"` so thinking-capable models do not burn CoT tokens on reactive ticks.
 */
export class PluginDecisionClient implements FastDecisionClient {
	private readonly models: FastDecisionModelPort;

	constructor(options: PluginDecisionClientOptions) {
		this.models = options.models;
	}

	async resolveModel(): Promise<FastDecisionModelTarget | undefined> {
		try {
			return await Promise.resolve(this.models.resolve());
		} catch {
			return undefined;
		}
	}

	async isConfigured(): Promise<boolean> {
		return (await this.resolveModel()) !== undefined;
	}

	private async completeFastModel(
		request: {
			readonly hasImage: boolean;
			readonly maxTokens: number;
			readonly messages: PluginModelCompleteRequest["messages"];
		},
		options: FastDecisionCallOptions,
	): Promise<{ readonly latencyMs: number; readonly result: PluginModelCompleteResult }> {
		const target = await Promise.resolve(this.models.resolve()).catch(() => undefined);
		if (target === undefined) {
			throw new FastDecisionApiError("unconfigured", "No decision.fast model is available");
		}
		if (options.signal?.aborted) {
			throw options.signal.reason instanceof Error
				? options.signal.reason
				: new Error(String(options.signal.reason ?? "aborted"));
		}

		const safeTimeoutMs = Math.max(1, Math.trunc(options.timeoutMs));
		const timeoutSignal = AbortSignal.timeout(safeTimeoutMs);
		const combinedSignal =
			options.signal === undefined
				? timeoutSignal
				: AbortSignal.any([options.signal, timeoutSignal]);
		const startedAt = performance.now();

		try {
			const result = await new Promise<PluginModelCompleteResult>((resolve, reject) => {
				const onAbort = (): void =>
					reject(
						combinedSignal.reason instanceof Error ? combinedSignal.reason : new Error("aborted"),
					);
				combinedSignal.addEventListener("abort", onAbort, { once: true });
				this.models
					.complete({
						capability: "decision.fast",
						input: request.hasImage ? "image" : "text",
						maxTokens: request.maxTokens,
						messages: request.messages,
						modelId: target.modelId,
						providerId: target.providerId,
						reasoning: "minimal",
						signal: combinedSignal,
						temperature: 0,
					})
					.then(resolve, reject)
					.finally(() => combinedSignal.removeEventListener("abort", onAbort));
			});
			return { latencyMs: Math.max(0, performance.now() - startedAt), result };
		} catch (error) {
			const latencyMs = Math.max(0, performance.now() - startedAt);
			if (options.signal?.aborted && !timeoutSignal.aborted) throw error;
			if (timeoutSignal.aborted) {
				throw new FastDecisionApiError(
					"timeout",
					`Fast decision model timed out after ${safeTimeoutMs}ms`,
					{ latencyMs },
				);
			}
			throw new FastDecisionApiError(
				classifyModelError(error),
				error instanceof Error ? error.message : String(error),
				{ latencyMs },
			);
		}
	}

	private async askQuestions(
		questions: Readonly<Record<string, QuestionSpec>>,
		image: { readonly bytes: Uint8Array; readonly mimeType: string },
		contextText: string,
		options: FastDecisionCallOptions,
	) {
		const hasImage = image.bytes.byteLength > 0;
		const text = `${contextText}\n\n${renderQuestions(questions)}`;
		const { latencyMs, result } = await this.completeFastModel(
			{
				hasImage,
				maxTokens: FAST_DECISION_MAX_OUTPUT_TOKENS,
				messages: [
					{ content: FAST_DECISION_SYSTEM_PROMPT, role: "system" },
					{
						content: hasImage
							? [
									{
										data: Buffer.from(image.bytes).toString("base64"),
										mimeType: image.mimeType,
										type: "image",
									},
									{ text, type: "text" },
								]
							: text,
						role: "user",
					},
				],
			},
			options,
		);

		const json = extractJsonObject(result.text);
		let raw: unknown;
		try {
			raw = json === undefined ? undefined : JSON.parse(json);
		} catch {
			raw = undefined;
		}
		const parsed = rawDecisionEnvelopeSchema.safeParse(raw);
		if (!parsed.success) {
			throw new FastDecisionApiError(
				"invalid_response",
				"Fast decision model returned no valid answers",
				{ latencyMs },
			);
		}
		return { data: parsed.data, latencyMs };
	}

	async decideActuatorStep(
		req: FastActuatorStepRequest,
		options: FastDecisionCallOptions,
	): Promise<FastActuatorVerdictResult> {
		const { contextText, frameBytes, messages } = buildFastActuatorMessages(req);
		const hasImage = frameBytes.byteLength > 0;
		const { latencyMs, result } = await this.completeFastModel(
			{ hasImage, maxTokens: FAST_ACTUATOR_MAX_OUTPUT_TOKENS, messages },
			options,
		);
		const verdict = parseFastActuatorVerdict(result.text);
		if (verdict === undefined) {
			throw new FastDecisionApiError(
				"invalid_response",
				"Fast actuator model returned no valid compact JSON verdict",
				{ latencyMs },
			);
		}
		return {
			inputTokens: estimateActuatorInputTokens(contextText, hasImage),
			latencyMs,
			verdict,
		};
	}

	async decideFastStep(
		req: DecisionFastRequest,
		options: FastDecisionCallOptions,
	): Promise<DecisionVerdict> {
		const sc = req.sharedContext;
		const contextText = [
			`Sub-goal objective: ${sc.objective}`,
			`Completion criteria: ${sc.completionCriteria}`,
			`Focused app: ${sc.focusedAppId ?? "unknown"}`,
			`Output: ${req.outputId} (frameSeq=${req.frameSeq}, isGridMode=${req.isGridMode}, truncated=${sc.truncatedCandidateCount})`,
			`Available text slots: ${sc.availableTextSlotKeys.join(", ") || "none"}`,
			`Recent step digests: ${sc.recentStepDigests.join(" | ") || "none"}`,
		].join("\n");
		const questions = {
			...STATIC_FAST_QUESTIONS,
			q_action: {
				criteria: req.actionCriteriaMap,
				instructions:
					"Given the annotated SoM screenshot and sub-goal objective, select the single best next UI action option ID to advance the sub-goal, or select sys:escalate_planner when uncertain or blocked.",
			},
		};

		const { data, latencyMs } = await this.askQuestions(
			questions,
			{ bytes: req.somFrameBytes, mimeType: req.imageMime },
			contextText,
			options,
		);
		const requireBinary = (pos: string, neg: string, id: keyof typeof data.answers): number => {
			const value = parseBinaryProb(data.answers[id], pos, neg);
			if (value === undefined) {
				throw new FastDecisionApiError("invalid_response", `Malformed binary answer for ${id}`, {
					latencyMs,
				});
			}
			return value;
		};
		const subgoalDoneProb = requireBinary("DONE", "IN_PROGRESS", "q_done");
		const stuckOrModalProb = requireBinary("STUCK_OR_MODAL", "NORMAL", "q_stuck");
		const screenIrreversibleRiskProb = requireBinary("IRREVERSIBLE_RISK", "SAFE", "q_risk");
		const actionChoice = parseActionChoice(data.answers.q_action, req.actionCriteriaMap);
		if (!actionChoice.ok) {
			throw new FastDecisionApiError(actionChoice.kind, actionChoice.message, { latencyMs });
		}
		if (!Object.hasOwn(req.actionCriteriaMap, actionChoice.chosenOptionId)) {
			throw new FastDecisionApiError(
				"invalid_choice",
				`Invalid option: ${actionChoice.chosenOptionId}`,
				{ latencyMs },
			);
		}

		const outputTokens = estimateOutputTokens(data);
		return DecisionVerdictSchema.parse({
			chosenOptionId: actionChoice.chosenOptionId,
			inputTokens: estimateInputTokens(data, contextText, req.somFrameBytes.byteLength > 0),
			latencyMs,
			...(outputTokens === undefined ? {} : { outputTokens }),
			screenIrreversibleRiskProb,
			stuckOrModalProb,
			subgoalDoneProb,
			top1Confidence: actionChoice.top1Confidence,
			top2Confidence: actionChoice.top2Confidence,
			...(actionChoice.top2OptionId === undefined
				? {}
				: { top2OptionId: actionChoice.top2OptionId }),
		});
	}

	async verifyTargetedRisk(
		rawReq: TargetedRiskVerifyRequest,
		options: FastDecisionCallOptions,
	): Promise<TargetedRiskVerifyVerdict> {
		const req = TargetedRiskVerifyRequestSchema.parse(rawReq);
		const contextText = [
			`Objective: ${req.objective}`,
			`Proposed UI action: ${req.actionDescription}`,
			...(req.candidateId === undefined ? [] : [`Candidate ID: ${req.candidateId}`]),
			...(req.candidateLabel === undefined ? [] : [`Candidate label: ${req.candidateLabel}`]),
			`Focused app: ${req.focusedAppId ?? "unknown"}`,
			`Suspect risk tags: ${req.suspectRiskTags.join(", ") || "none"}`,
			`Output: ${req.outputId} (frameSeq=${req.frameSeq})`,
		].join("\n");

		const { data, latencyMs } = await this.askQuestions(
			TARGETED_RISK_QUESTIONS,
			{ bytes: req.frameBytes, mimeType: req.imageMime },
			contextText,
			options,
		);
		const answer = data.answers.q_targeted_risk;
		const irreversibleHarmProb = parseBinaryProb(
			answer,
			"BLOCK_IRREVERSIBLE_HARM",
			"ALLOW_SAFE_PROCEED",
		);
		if (irreversibleHarmProb === undefined) {
			throw new FastDecisionApiError(
				"invalid_response",
				"Malformed binary answer for q_targeted_risk",
				{ latencyMs },
			);
		}
		const dist = answer?.probabilities ?? answer?.scores;
		const allowSafeProceedProb =
			dist !== undefined && typeof dist.ALLOW_SAFE_PROCEED === "number"
				? clamp01(dist.ALLOW_SAFE_PROCEED)
				: clamp01(1 - irreversibleHarmProb);

		const outputTokens = estimateOutputTokens(data);
		return TargetedRiskVerifyVerdictSchema.parse({
			allowSafeProceedProb,
			inputTokens: estimateInputTokens(data, contextText, req.frameBytes.byteLength > 0),
			irreversibleHarmProb,
			latencyMs,
			...(outputTokens === undefined ? {} : { outputTokens }),
		});
	}
}
