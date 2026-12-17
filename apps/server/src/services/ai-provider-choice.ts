import type { PluginDecisionChoiceRequest, PluginDecisionChoiceResult } from "@tsukaima/sdk";

export interface DecidedChoice {
	readonly choice: string;
	readonly confidence?: number;
	readonly reason?: string;
}

export function toDecisionResult(
	modelId: string,
	providerId: string,
	choice: DecidedChoice,
): PluginDecisionChoiceResult {
	return {
		choice: choice.choice,
		modelId,
		providerId,
		...(choice.confidence === undefined ? {} : { confidence: choice.confidence }),
		...(choice.reason === undefined ? {} : { reason: choice.reason }),
	};
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function clampConfidence(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value)
		? Math.min(1, Math.max(0, value))
		: undefined;
}

export function parseDecisionJson(
	text: string,
	optionKeys: readonly string[],
): DecidedChoice | undefined {
	const start = text.indexOf("{");
	const end = text.lastIndexOf("}");
	const candidate = start >= 0 && end > start ? text.slice(start, end + 1) : text;
	let parsed: unknown;
	try {
		parsed = JSON.parse(candidate);
	} catch {
		const matched = optionKeys.find((key) => text.trim() === key || text.includes(key));
		return matched === undefined ? undefined : { choice: matched };
	}
	if (!isRecord(parsed)) return undefined;
	const choice = typeof parsed.choice === "string" ? parsed.choice : undefined;
	if (choice === undefined || !optionKeys.includes(choice)) {
		const matched = optionKeys.find((key) => text.includes(key));
		return matched === undefined ? undefined : { choice: matched };
	}
	const confidence = clampConfidence(parsed.confidence);
	return {
		choice,
		...(confidence === undefined ? {} : { confidence }),
		...(typeof parsed.reason === "string" && parsed.reason.length > 0
			? { reason: parsed.reason }
			: {}),
	};
}

export async function requestSystemOneChoice(
	fetchImplementation: typeof globalThis.fetch,
	baseUrl: string,
	apiKey: string,
	headers: Readonly<Record<string, string>>,
	modelId: string,
	request: PluginDecisionChoiceRequest,
	options: Readonly<Record<string, string>>,
): Promise<DecidedChoice | undefined> {
	const response = await fetchImplementation(`${baseUrl}/systemone`, {
		body: JSON.stringify({
			model: modelId,
			questions: {
				routing: { criteria: options, instructions: request.instructions, type: "choice" },
			},
			state: request.context,
		}),
		headers: {
			...headers,
			authorization: `Bearer ${apiKey}`,
			"content-type": "application/json",
		},
		method: "POST",
		...(request.signal === undefined ? {} : { signal: request.signal }),
	});
	if (!response.ok) {
		if (response.status === 404 || response.status === 405) return undefined;
		throw new Error(`Decision request failed with ${response.status}`);
	}
	const payload = (await response.json()) as {
		readonly answers?: {
			readonly routing?: {
				readonly choice?: unknown;
				readonly confidence?: unknown;
				readonly reason?: unknown;
			};
		};
	};
	const answer = payload.answers?.routing;
	const choice = typeof answer?.choice === "string" ? answer.choice : undefined;
	if (choice === undefined || !Object.hasOwn(options, choice)) return undefined;
	const confidence = clampConfidence(answer?.confidence);
	return {
		choice,
		...(confidence === undefined ? {} : { confidence }),
		...(typeof answer?.reason === "string" && answer.reason.length > 0
			? { reason: answer.reason }
			: {}),
	};
}

export async function requestOpenAiChoice(
	fetchImplementation: typeof globalThis.fetch,
	baseUrl: string,
	apiKey: string,
	headers: Readonly<Record<string, string>>,
	modelId: string,
	request: PluginDecisionChoiceRequest,
	options: Readonly<Record<string, string>>,
): Promise<DecidedChoice> {
	const optionKeys = Object.keys(options);
	const system = [
		"You are a routing classifier. Choose exactly one option and answer with JSON only.",
		`Options: ${optionKeys.map((key) => `${key} (${options[key]})`).join("; ")}.`,
		'Answer with {"choice":"<option key>","confidence":<0..1>,"reason":"<short reason>"}.',
	].join("\n");
	const response = await fetchImplementation(`${baseUrl}/chat/completions`, {
		body: JSON.stringify({
			messages: [
				{ content: system, role: "system" },
				{ content: request.context, role: "user" },
			],
			model: modelId,
			...(request.maxTokens === undefined ? {} : { max_tokens: request.maxTokens }),
			response_format: { type: "json_object" },
			temperature: 0,
		}),
		headers: {
			...headers,
			authorization: `Bearer ${apiKey}`,
			"content-type": "application/json",
		},
		method: "POST",
		...(request.signal === undefined ? {} : { signal: request.signal }),
	});
	if (!response.ok) {
		throw new Error(`Decision request failed with ${response.status}`);
	}
	const payload = (await response.json()) as {
		readonly choices?: readonly { readonly message?: { readonly content?: string | null } }[];
	};
	const text = payload.choices?.[0]?.message?.content ?? "";
	const parsed = parseDecisionJson(text, optionKeys);
	if (parsed === undefined) {
		throw new Error("Decision model did not return a known option");
	}
	return parsed;
}
