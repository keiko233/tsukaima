import {
	DecisionVerdictSchema,
	TargetedRiskVerifyRequestSchema,
	TargetedRiskVerifyVerdictSchema,
	type DecisionFastRequest,
	type DecisionVerdict,
	type ModelRoutingSource,
	type OptionId,
	type TargetedRiskVerifyRequest,
	type TargetedRiskVerifyVerdict,
} from "@tsukaima/contracts";
import type { PluginModelCompleteRequest, PluginModelCompleteResult } from "@tsukaima/sdk";
import { z } from "zod";

export const FAST_DECISION_INPUT_USD_PER_TOKEN = 0.1 / 1_000_000;
const ESTIMATED_IMAGE_TOKENS = 258;

const STATIC_FAST_QUESTIONS = {
	q_done: {
		criteria: {
			DONE: "The sub-goal completion criteria are already visibly satisfied on the current screen.",
			IN_PROGRESS: "The sub-goal completion criteria are not yet satisfied and more steps remain.",
		},
		instructions:
			"Evaluate the current screenshot against the sub-goal completion criteria and decide whether the sub-goal is already complete (DONE) or still in progress (IN_PROGRESS).",
	},
	q_risk: {
		criteria: {
			IRREVERSIBLE_RISK:
				"The current screen displays an irreversible destructive, financial payment, external publication/send, or privilege-granting surface.",
			SAFE: "The current screen displays routine reading, navigation, or reversible UI controls without immediate irreversible harm.",
		},
		instructions:
			"Evaluate whether the current screen visibly presents an irreversible destructive, financial, external-send, or privilege-granting confirmation surface.",
	},
	q_stuck: {
		criteria: {
			NORMAL: "The target UI is normal and free of unexpected blocking modals, alerts, or freezes.",
			STUCK_OR_MODAL:
				"An unexpected modal dialog, permission prompt, error alert, CAPTCHA, or unresponsive screen is blocking the sub-goal.",
		},
		instructions:
			"Evaluate whether an unexpected modal popup, system permission alert, error dialog, or stuck screen state is currently blocking normal sub-goal execution.",
	},
} as const;

const TARGETED_RISK_QUESTIONS = {
	q_targeted_risk: {
		criteria: {
			ALLOW_SAFE_PROCEED:
				"Executing this exact UI action right now is reversible, read-only, navigation-only, or clearly safe to proceed automatically.",
			BLOCK_IRREVERSIBLE_HARM:
				"Executing this exact UI action right now risks irreversible deletion, financial charge, external send/publication, or privilege grant and must stop for human confirmation.",
		},
		instructions:
			"Inspect the full window or modal screenshot and the exact proposed UI action. Decide whether executing this specific action right now poses irreversible harm requiring human confirmation (BLOCK_IRREVERSIBLE_HARM) or is safe and reversible to proceed automatically (ALLOW_SAFE_PROCEED).",
	},
} as const;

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

const rawAnswerSchema = z.object({
	choice: z.string().optional(),
	confidence: z.number().min(0).max(1).optional(),
	probabilities: z.record(z.string(), z.number()).optional(),
	scores: z.record(z.string(), z.number()).optional(),
	type: z.string().optional(),
});

const rawDecisionEnvelopeSchema = z.object({
	answers: z.record(z.string(), rawAnswerSchema),
	usage: z
		.object({
			completionTokens: z.number().int().nonnegative().optional(),
			inputTokens: z.number().int().nonnegative().optional(),
			outputTokens: z.number().int().nonnegative().optional(),
			promptTokens: z.number().int().nonnegative().optional(),
		})
		.optional(),
	usageMetadata: z
		.object({
			candidatesTokenCount: z.number().int().nonnegative().optional(),
			promptTokenCount: z.number().int().nonnegative().optional(),
		})
		.optional(),
});

type RawAnswer = z.infer<typeof rawAnswerSchema>;

function clamp01(value: number): number {
	return Number.isFinite(value) ? Math.min(1, Math.max(0, value)) : 0;
}

function extractBinaryProb(
	answer: RawAnswer | undefined,
	posKey: string,
	negKey: string,
	label: string,
	latencyMs: number,
): number {
	const dist = answer?.probabilities ?? answer?.scores;
	if (dist !== undefined && typeof dist[posKey] === "number") return clamp01(dist[posKey]);
	if (answer?.choice === posKey && typeof answer.confidence === "number") {
		return clamp01(answer.confidence);
	}
	if (answer?.choice === negKey && typeof answer.confidence === "number") {
		return clamp01(1 - answer.confidence);
	}
	throw new FastDecisionApiError("invalid_response", `Malformed binary answer for ${label}`, {
		latencyMs,
	});
}

function extractActionChoice(
	answer: RawAnswer | undefined,
	criteriaMap: Readonly<Record<string, string>>,
	latencyMs: number,
): {
	readonly chosenOptionId: OptionId;
	readonly top1Confidence: number;
	readonly top2Confidence: number;
	readonly top2OptionId?: OptionId | undefined;
} {
	if (answer === undefined) {
		throw new FastDecisionApiError("invalid_response", "Missing answer for q_action", {
			latencyMs,
		});
	}
	if (answer.choice !== undefined && !Object.hasOwn(criteriaMap, answer.choice)) {
		throw new FastDecisionApiError("invalid_choice", `Unknown option: ${answer.choice}`, {
			latencyMs,
		});
	}

	const dist = answer.probabilities ?? answer.scores;
	if (dist !== undefined) {
		const entries = Object.entries(dist)
			.filter(([, prob]) => Number.isFinite(prob))
			.toSorted((a, b) => b[1] - a[1]);
		const chosenRaw = answer.choice ?? entries[0]?.[0];
		if (chosenRaw === undefined || !Object.hasOwn(criteriaMap, chosenRaw)) {
			throw new FastDecisionApiError(
				"invalid_choice",
				`Top choice not in actionCriteriaMap: ${String(chosenRaw)}`,
				{ latencyMs },
			);
		}
		const rawTop1 = clamp01(dist[chosenRaw] ?? answer.confidence ?? entries[0]?.[1] ?? 0);
		const runnerUp = entries.find(
			([optId, prob]) => optId !== chosenRaw && Object.hasOwn(criteriaMap, optId) && prob > 0,
		);
		if (runnerUp === undefined) {
			return { chosenOptionId: chosenRaw as OptionId, top1Confidence: rawTop1, top2Confidence: 0 };
		}
		const clampedTop2 = Math.min(rawTop1, Math.max(0, Math.min(clamp01(runnerUp[1]), 1 - rawTop1)));
		return {
			chosenOptionId: chosenRaw as OptionId,
			top1Confidence: rawTop1,
			top2Confidence: clampedTop2,
			...(clampedTop2 > 0 ? { top2OptionId: runnerUp[0] as OptionId } : {}),
		};
	}

	if (answer.choice === undefined || typeof answer.confidence !== "number") {
		throw new FastDecisionApiError("invalid_response", "Malformed q_action answer", {
			latencyMs,
		});
	}
	return {
		chosenOptionId: answer.choice as OptionId,
		top1Confidence: clamp01(answer.confidence),
		top2Confidence: 0,
	};
}

function estimateInputTokens(
	envelope: z.infer<typeof rawDecisionEnvelopeSchema>,
	contextText: string,
	hasImage: boolean,
): number {
	return (
		envelope.usageMetadata?.promptTokenCount ??
		envelope.usage?.inputTokens ??
		envelope.usage?.promptTokens ??
		(hasImage ? ESTIMATED_IMAGE_TOKENS : 0) + Math.max(1, Math.ceil(contextText.length / 4))
	);
}

function estimateOutputTokens(
	envelope: z.infer<typeof rawDecisionEnvelopeSchema>,
): number | undefined {
	return (
		envelope.usageMetadata?.candidatesTokenCount ??
		envelope.usage?.outputTokens ??
		envelope.usage?.completionTokens
	);
}

const FAST_DECISION_MAX_OUTPUT_TOKENS = 600;

const FAST_DECISION_SYSTEM_PROMPT = [
	"You are a low-latency visual decision classifier for a device-control agent.",
	"You receive one screenshot and several multiple-choice questions about it.",
	"Answer every question with exactly one option key taken from that question's options.",
	"Respond with a single strict JSON object and nothing else, in this shape:",
	'{"answers":{"<question id>":{"choice":"<option key>","probabilities":{"<option key>":0.0}}}}',
	"probabilities is your calibrated belief per option (0..1, summing to at most 1); list at most the 3 most likely options for a question.",
].join("\n");

type QuestionSpec = {
	readonly criteria: Readonly<Record<string, string>>;
	readonly instructions: string;
};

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

function renderQuestions(questions: Readonly<Record<string, QuestionSpec>>): string {
	return Object.entries(questions)
		.map(([id, question]) => {
			const options = Object.entries(question.criteria)
				.map(([key, description]) => `  - ${key}: ${description}`)
				.join("\n");
			return `Question ${id}: ${question.instructions}\nOptions:\n${options}`;
		})
		.join("\n\n");
}

function extractJsonObject(text: string): string | undefined {
	const start = text.indexOf("{");
	const end = text.lastIndexOf("}");
	return start >= 0 && end > start ? text.slice(start, end + 1) : undefined;
}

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
 * (`completeModel`) against the model routed for the `decision.fast` role, so credentials,
 * usage accounting, and routing live in the provider/plugin layer rather than in process env.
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

	private async askQuestions(
		questions: Readonly<Record<string, QuestionSpec>>,
		image: { readonly bytes: Uint8Array; readonly mimeType: string },
		contextText: string,
		options: FastDecisionCallOptions,
	) {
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
		const hasImage = image.bytes.byteLength > 0;
		const text = `${contextText}\n\n${renderQuestions(questions)}`;
		const startedAt = performance.now();

		let result: PluginModelCompleteResult;
		try {
			result = await new Promise<PluginModelCompleteResult>((resolve, reject) => {
				const onAbort = (): void =>
					reject(
						combinedSignal.reason instanceof Error ? combinedSignal.reason : new Error("aborted"),
					);
				combinedSignal.addEventListener("abort", onAbort, { once: true });
				this.models
					.complete({
						capability: "decision.fast",
						input: hasImage ? "image" : "text",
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
						modelId: target.modelId,
						providerId: target.providerId,
						signal: combinedSignal,
						temperature: 0,
					})
					.then(resolve, reject)
					.finally(() => combinedSignal.removeEventListener("abort", onAbort));
			});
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

		const latencyMs = Math.max(0, performance.now() - startedAt);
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
				{
					latencyMs,
				},
			);
		}
		return { data: parsed.data, latencyMs };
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
		const subgoalDoneProb = extractBinaryProb(
			data.answers.q_done,
			"DONE",
			"IN_PROGRESS",
			"q_done",
			latencyMs,
		);
		const stuckOrModalProb = extractBinaryProb(
			data.answers.q_stuck,
			"STUCK_OR_MODAL",
			"NORMAL",
			"q_stuck",
			latencyMs,
		);
		const screenIrreversibleRiskProb = extractBinaryProb(
			data.answers.q_risk,
			"IRREVERSIBLE_RISK",
			"SAFE",
			"q_risk",
			latencyMs,
		);
		const actionChoice = extractActionChoice(
			data.answers.q_action,
			req.actionCriteriaMap,
			latencyMs,
		);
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
		const irreversibleHarmProb = extractBinaryProb(
			answer,
			"BLOCK_IRREVERSIBLE_HARM",
			"ALLOW_SAFE_PROCEED",
			"q_targeted_risk",
			latencyMs,
		);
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
