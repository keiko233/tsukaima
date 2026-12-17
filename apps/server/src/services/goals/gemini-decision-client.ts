import {
	DecisionVerdictSchema,
	TargetedRiskVerifyRequestSchema,
	TargetedRiskVerifyVerdictSchema,
	type DecisionFastRequest,
	type DecisionVerdict,
	type OptionId,
	type TargetedRiskVerifyRequest,
	type TargetedRiskVerifyVerdict,
} from "@tsukaima/contracts";
import { z } from "zod";

export const GEMINI_DECISIONS_API_URL =
	"https://generativelanguage.googleapis.com/v1beta/decisions";
export const DEFAULT_GEMINI_DECISION_FAST_MODEL = "gemini-decision-2";
export const GEMINI_DECISION_INPUT_USD_PER_TOKEN = 0.1 / 1_000_000;
const ESTIMATED_IMAGE_TOKENS = 258;

const STATIC_FAST_QUESTIONS = {
	q_done: {
		criteria: {
			DONE: "The sub-goal completion criteria are already visibly satisfied on the current screen.",
			IN_PROGRESS: "The sub-goal completion criteria are not yet satisfied and more steps remain.",
		},
		instructions:
			"Evaluate the current screenshot against the sub-goal completion criteria and decide whether the sub-goal is already complete (DONE) or still in progress (IN_PROGRESS).",
		type: "choice",
	},
	q_risk: {
		criteria: {
			IRREVERSIBLE_RISK:
				"The current screen displays an irreversible destructive, financial payment, external publication/send, or privilege-granting surface.",
			SAFE: "The current screen displays routine reading, navigation, or reversible UI controls without immediate irreversible harm.",
		},
		instructions:
			"Evaluate whether the current screen visibly presents an irreversible destructive, financial, external-send, or privilege-granting confirmation surface.",
		type: "choice",
	},
	q_stuck: {
		criteria: {
			NORMAL: "The target UI is normal and free of unexpected blocking modals, alerts, or freezes.",
			STUCK_OR_MODAL:
				"An unexpected modal dialog, permission prompt, error alert, CAPTCHA, or unresponsive screen is blocking the sub-goal.",
		},
		instructions:
			"Evaluate whether an unexpected modal popup, system permission alert, error dialog, or stuck screen state is currently blocking normal sub-goal execution.",
		type: "choice",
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
		type: "choice",
	},
} as const;

export type GeminiDecisionErrorKind =
	| "timeout"
	| "rate_limit"
	| "server_error"
	| "network_error"
	| "client_error"
	| "invalid_response"
	| "invalid_choice"
	| "unconfigured";

export class GeminiDecisionApiError extends Error {
	readonly isTransient: boolean;
	readonly kind: GeminiDecisionErrorKind;
	readonly latencyMs: number;
	readonly status?: number | undefined;

	constructor(
		kind: GeminiDecisionErrorKind,
		message: string,
		options?: { readonly latencyMs?: number | undefined; readonly status?: number | undefined },
	) {
		super(message);
		this.name = "GeminiDecisionApiError";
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
			inputTokens: z.number().int().nonnegative().optional(),
			promptTokens: z.number().int().nonnegative().optional(),
		})
		.optional(),
	usageMetadata: z
		.object({ promptTokenCount: z.number().int().nonnegative().optional() })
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
	throw new GeminiDecisionApiError("invalid_response", `Malformed binary answer for ${label}`, {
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
		throw new GeminiDecisionApiError("invalid_response", "Missing answer for q_action", {
			latencyMs,
		});
	}
	if (answer.choice !== undefined && !Object.hasOwn(criteriaMap, answer.choice)) {
		throw new GeminiDecisionApiError("invalid_choice", `Unknown option: ${answer.choice}`, {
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
			throw new GeminiDecisionApiError(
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
		throw new GeminiDecisionApiError("invalid_response", "Malformed q_action answer", {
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

function buildMultimodalInput(imageBytes: Uint8Array, mimeType: string, text: string) {
	return imageBytes.byteLength > 0
		? [{ inlineData: { data: Buffer.from(imageBytes).toString("base64"), mimeType } }, { text }]
		: [{ text }];
}

export interface GeminiDecisionClientOptions {
	readonly endpointUrl?: string | undefined;
	readonly env: Readonly<Record<string, string | undefined>>;
	readonly fetch?: ((url: string, init: RequestInit) => Promise<Response>) | undefined;
	readonly modelId?: string | undefined;
}

export interface GeminiDecisionCallOptions {
	readonly signal?: AbortSignal | undefined;
	readonly timeoutMs: number;
}

export class GeminiDecisionClient {
	private readonly endpointUrl: string;
	private readonly env: Readonly<Record<string, string | undefined>>;
	private readonly modelId: string;
	private readonly request: (url: string, init: RequestInit) => Promise<Response>;

	constructor(options: GeminiDecisionClientOptions) {
		this.env = options.env;
		this.endpointUrl = options.endpointUrl ?? GEMINI_DECISIONS_API_URL;
		this.modelId = options.modelId ?? DEFAULT_GEMINI_DECISION_FAST_MODEL;
		this.request = options.fetch ?? fetch;
	}

	isConfigured(): boolean {
		return (this.env.GEMINI_API_KEY ?? "").trim().length > 0;
	}

	private async postDecisions(body: Record<string, unknown>, options: GeminiDecisionCallOptions) {
		const apiKey = this.env.GEMINI_API_KEY?.trim();
		if (!apiKey) throw new GeminiDecisionApiError("unconfigured", "Missing GEMINI_API_KEY");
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

		let response: Response;
		try {
			response = await this.request(this.endpointUrl, {
				body: JSON.stringify(body),
				headers: { "content-type": "application/json", "x-goog-api-key": apiKey },
				method: "POST",
				redirect: "error",
				signal: combinedSignal,
			});
		} catch (error) {
			const latencyMs = Math.max(0, performance.now() - startedAt);
			if (options.signal?.aborted && !timeoutSignal.aborted) throw error;
			const isTimeout =
				timeoutSignal.aborted ||
				(error instanceof Error && (error.name === "TimeoutError" || error.name === "AbortError"));
			const msg = isTimeout
				? `Gemini Decisions API timed out after ${safeTimeoutMs}ms`
				: error instanceof Error
					? error.message
					: String(error);
			throw new GeminiDecisionApiError(isTimeout ? "timeout" : "network_error", msg, { latencyMs });
		}

		const latencyMs = Math.max(0, performance.now() - startedAt);
		if (!response.ok) {
			const kind: GeminiDecisionErrorKind =
				response.status === 429
					? "rate_limit"
					: response.status >= 500
						? "server_error"
						: "client_error";
			throw new GeminiDecisionApiError(kind, `Decisions API HTTP ${response.status}`, {
				latencyMs,
				status: response.status,
			});
		}

		const rawJson = await response.json().catch(() => {
			throw new GeminiDecisionApiError("invalid_response", "Invalid JSON from Decisions API", {
				latencyMs,
			});
		});
		const parsed = rawDecisionEnvelopeSchema.safeParse(rawJson);
		if (!parsed.success) {
			throw new GeminiDecisionApiError("invalid_response", "Decisions API schema mismatch", {
				latencyMs,
			});
		}
		return { data: parsed.data, latencyMs };
	}

	async decideFastStep(
		req: DecisionFastRequest,
		options: GeminiDecisionCallOptions,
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
				type: "choice",
			},
		};

		const { data, latencyMs } = await this.postDecisions(
			{
				input: buildMultimodalInput(req.somFrameBytes, req.imageMime, contextText),
				mediaResolution: req.mediaResolution,
				model: this.modelId,
				questions,
			},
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
			throw new GeminiDecisionApiError(
				"invalid_choice",
				`Invalid option: ${actionChoice.chosenOptionId}`,
				{ latencyMs },
			);
		}

		return DecisionVerdictSchema.parse({
			chosenOptionId: actionChoice.chosenOptionId,
			inputTokens: estimateInputTokens(data, contextText, req.somFrameBytes.byteLength > 0),
			latencyMs,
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
		options: GeminiDecisionCallOptions,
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

		const { data, latencyMs } = await this.postDecisions(
			{
				input: buildMultimodalInput(req.frameBytes, req.imageMime, contextText),
				model: this.modelId,
				questions: TARGETED_RISK_QUESTIONS,
			},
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

		return TargetedRiskVerifyVerdictSchema.parse({
			allowSafeProceedProb,
			inputTokens: estimateInputTokens(data, contextText, req.frameBytes.byteLength > 0),
			irreversibleHarmProb,
			latencyMs,
		});
	}
}
