import type { OptionId } from "@tsukaima/contracts";
import { z } from "zod";

export const ESTIMATED_IMAGE_TOKENS = 258;
export const FAST_DECISION_MAX_OUTPUT_TOKENS = 600;

export const STATIC_FAST_QUESTIONS = {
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

export const TARGETED_RISK_QUESTIONS = {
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

export const FAST_DECISION_SYSTEM_PROMPT = [
	"You are a low-latency visual decision classifier for a device-control agent.",
	"You receive one screenshot and several multiple-choice questions about it.",
	"Answer every question with exactly one option key taken from that question's options.",
	"Respond with a single strict JSON object and nothing else, in this shape:",
	'{"answers":{"<question id>":{"choice":"<option key>","probabilities":{"<option key>":0.0}}}}',
	"probabilities is your calibrated belief per option (0..1, summing to at most 1); list at most the 3 most likely options for a question.",
].join("\n");

export interface QuestionSpec {
	readonly criteria: Readonly<Record<string, string>>;
	readonly instructions: string;
}

export const rawAnswerSchema = z.object({
	choice: z.string().optional(),
	confidence: z.number().min(0).max(1).optional(),
	probabilities: z.record(z.string(), z.number()).optional(),
	scores: z.record(z.string(), z.number()).optional(),
	type: z.string().optional(),
});

export const rawDecisionEnvelopeSchema = z.object({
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

export type RawAnswer = z.infer<typeof rawAnswerSchema>;
export type RawDecisionEnvelope = z.infer<typeof rawDecisionEnvelopeSchema>;

export function clamp01(value: number): number {
	return Number.isFinite(value) ? Math.min(1, Math.max(0, value)) : 0;
}

export function extractJsonObject(text: string): string | undefined {
	const start = text.indexOf("{");
	const end = text.lastIndexOf("}");
	return start >= 0 && end > start ? text.slice(start, end + 1) : undefined;
}

export function renderQuestions(questions: Readonly<Record<string, QuestionSpec>>): string {
	return Object.entries(questions)
		.map(([id, question]) => {
			const options = Object.entries(question.criteria)
				.map(([key, description]) => `  - ${key}: ${description}`)
				.join("\n");
			return `Question ${id}: ${question.instructions}\nOptions:\n${options}`;
		})
		.join("\n\n");
}

export function estimateInputTokens(
	envelope: RawDecisionEnvelope,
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

export function estimateOutputTokens(envelope: RawDecisionEnvelope): number | undefined {
	return (
		envelope.usageMetadata?.candidatesTokenCount ??
		envelope.usage?.outputTokens ??
		envelope.usage?.completionTokens
	);
}

export function parseBinaryProb(
	answer: RawAnswer | undefined,
	posKey: string,
	negKey: string,
): number | undefined {
	const dist = answer?.probabilities ?? answer?.scores;
	if (dist !== undefined && typeof dist[posKey] === "number") return clamp01(dist[posKey]);
	if (answer?.choice === posKey && typeof answer.confidence === "number") {
		return clamp01(answer.confidence);
	}
	if (answer?.choice === negKey && typeof answer.confidence === "number") {
		return clamp01(1 - answer.confidence);
	}
	return undefined;
}

export type ActionChoiceResult =
	| {
			readonly chosenOptionId: OptionId;
			readonly ok: true;
			readonly top1Confidence: number;
			readonly top2Confidence: number;
			readonly top2OptionId?: OptionId | undefined;
	  }
	| {
			readonly kind: "invalid_choice" | "invalid_response";
			readonly message: string;
			readonly ok: false;
	  };

export function parseActionChoice(
	answer: RawAnswer | undefined,
	criteriaMap: Readonly<Record<string, string>>,
): ActionChoiceResult {
	if (answer === undefined) {
		return { kind: "invalid_response", message: "Missing answer for q_action", ok: false };
	}
	if (answer.choice !== undefined && !Object.hasOwn(criteriaMap, answer.choice)) {
		return { kind: "invalid_choice", message: `Unknown option: ${answer.choice}`, ok: false };
	}

	const dist = answer.probabilities ?? answer.scores;
	if (dist !== undefined) {
		const entries = Object.entries(dist)
			.filter(([, prob]) => Number.isFinite(prob))
			.toSorted((a, b) => b[1] - a[1]);
		const chosenRaw = answer.choice ?? entries[0]?.[0];
		if (chosenRaw === undefined || !Object.hasOwn(criteriaMap, chosenRaw)) {
			return {
				kind: "invalid_choice",
				message: `Top choice not in actionCriteriaMap: ${String(chosenRaw)}`,
				ok: false,
			};
		}
		const rawTop1 = clamp01(dist[chosenRaw] ?? answer.confidence ?? entries[0]?.[1] ?? 0);
		const runnerUp = entries.find(
			([optId, prob]) => optId !== chosenRaw && Object.hasOwn(criteriaMap, optId) && prob > 0,
		);
		if (runnerUp === undefined) {
			return {
				chosenOptionId: chosenRaw as OptionId,
				ok: true,
				top1Confidence: rawTop1,
				top2Confidence: 0,
			};
		}
		const clampedTop2 = Math.min(rawTop1, Math.max(0, Math.min(clamp01(runnerUp[1]), 1 - rawTop1)));
		return {
			chosenOptionId: chosenRaw as OptionId,
			ok: true,
			top1Confidence: rawTop1,
			top2Confidence: clampedTop2,
			...(clampedTop2 > 0 ? { top2OptionId: runnerUp[0] as OptionId } : {}),
		};
	}

	if (answer.choice === undefined || typeof answer.confidence !== "number") {
		return { kind: "invalid_response", message: "Malformed q_action answer", ok: false };
	}
	return {
		chosenOptionId: answer.choice as OptionId,
		ok: true,
		top1Confidence: clamp01(answer.confidence),
		top2Confidence: 0,
	};
}
