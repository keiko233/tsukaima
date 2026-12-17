import { isPlainObject } from "es-toolkit";
import {
	cancelVideoJobPluginModel,
	generateImagePluginModel,
	pollVideoJobPluginModel,
	submitVideoJobPluginModel,
} from "./media-model-bridge.ts";
import { isVisionChatModel, MODEL_CAPABILITIES } from "./model-capabilities.ts";
import {
	synthesizeSpeechPluginModel,
	type PluginSpeechSynthesizeRequest,
	type PluginSpeechSynthesizeResult,
} from "./speech.ts";
import type {
	PluginAudioTranscribeRequest,
	PluginAudioTranscribeResult,
	PluginDecisionChoiceRequest,
	PluginDecisionChoiceResult,
	PluginEmbeddingRequest,
	PluginEmbeddingResult,
	PluginImageGenerateRequest,
	PluginImageGenerateResult,
	PluginModelCompleteMessage,
	PluginModelCompleteRequest,
	PluginModelCompleteResult,
	PluginModelDescriptor,
	PluginModelInfo,
	PluginModelMessageContentPart,
	PluginModelProvider,
	PluginModelQuery,
	PluginModelRegistry,
	PluginVideoGenerateRequest,
	PluginVideoJobHandle,
	PluginVideoJobStatus,
} from "./types.ts";

interface DecisionChoiceTarget {
	readonly provider: PluginModelProvider;
	readonly modelId?: string;
}

async function safeListModels(
	provider: PluginModelProvider,
): Promise<readonly PluginModelDescriptor[]> {
	try {
		return (await provider.listModels?.()) ?? [];
	} catch {
		return [];
	}
}

function preferredDecisionModel(
	descriptors: readonly PluginModelDescriptor[],
): PluginModelDescriptor | undefined {
	return (
		descriptors.find((descriptor) =>
			descriptor.capabilities.includes(MODEL_CAPABILITIES.decisionChoice),
		) ??
		descriptors.find((descriptor) =>
			descriptor.capabilities.includes(MODEL_CAPABILITIES.sidechat),
		) ??
		descriptors[0]
	);
}

async function resolveDecisionChoiceTarget(
	providers: ReadonlyMap<string, PluginModelProvider>,
	request: PluginDecisionChoiceRequest,
): Promise<DecisionChoiceTarget> {
	if (request.providerId !== undefined) {
		const provider = providers.get(request.providerId);
		if (provider === undefined) {
			throw new Error(`Model provider ${request.providerId} is not registered`);
		}
		if ((await provider.isConfigured?.()) === false) {
			throw new Error(`Model provider ${request.providerId} is not configured`);
		}
		if (request.modelId !== undefined) return { modelId: request.modelId, provider };
		if (provider.listModels === undefined) return { provider };
		const modelId = preferredDecisionModel(await safeListModels(provider))?.id;
		return { ...(modelId === undefined ? {} : { modelId }), provider };
	}

	const configured: PluginModelProvider[] = [];
	for (const provider of providers.values()) {
		if ((await provider.isConfigured?.()) === false) continue;
		configured.push(provider);
	}

	if (request.modelId !== undefined) {
		for (const provider of configured) {
			if (provider.listModels === undefined) continue;
			const descriptors = await safeListModels(provider);
			if (descriptors.some((descriptor) => descriptor.id === request.modelId)) {
				return { modelId: request.modelId, provider };
			}
		}
		const fallback = configured.find(
			(provider) =>
				provider.decideChoice !== undefined ||
				provider.decisionChoice !== undefined ||
				provider.listModels === undefined,
		);
		if (fallback !== undefined) return { modelId: request.modelId, provider: fallback };
		throw new Error(`Model ${request.modelId} is not available from any configured provider`);
	}

	for (const capability of [MODEL_CAPABILITIES.decisionChoice, MODEL_CAPABILITIES.sidechat]) {
		for (const provider of configured) {
			if (provider.listModels === undefined) continue;
			const matched = (await safeListModels(provider)).find((descriptor) =>
				descriptor.capabilities.includes(capability),
			);
			if (matched !== undefined) return { modelId: matched.id, provider };
		}
	}

	const fallback = configured[0];
	if (fallback === undefined) {
		throw new Error("No configured model provider can decide a choice");
	}
	if (fallback.listModels === undefined) return { provider: fallback };
	const modelId = preferredDecisionModel(await safeListModels(fallback))?.id;
	return { ...(modelId === undefined ? {} : { modelId }), provider: fallback };
}

function buildDecisionChoicePrompt(request: PluginDecisionChoiceRequest): string {
	const options = Object.entries(request.options);
	const optionLines =
		options.length === 0
			? "- (no options)"
			: options.map(([key, description]) => `- ${key}: ${description}`).join("\n");
	return [
		"Choose exactly one option for the task below.",
		"",
		"Instructions:",
		request.instructions,
		"",
		"Context:",
		request.context,
		"",
		"Options:",
		optionLines,
		"",
		'Respond with strict JSON only, for example {"decision":"<option key>","confidence":0.0,"reason":"short reason"}.',
		"The decision must be one of the option keys above.",
	].join("\n");
}

function extractJsonObject(text: string): string | undefined {
	const start = text.indexOf("{");
	if (start === -1) return undefined;
	let depth = 0;
	let escaped = false;
	let inString = false;
	for (let index = start; index < text.length; index += 1) {
		const char = text[index];
		if (inString) {
			if (escaped) escaped = false;
			else if (char === "\\") escaped = true;
			else if (char === '"') inString = false;
			continue;
		}
		if (char === '"') {
			inString = true;
			continue;
		}
		if (char === "{") depth += 1;
		else if (char === "}") {
			depth -= 1;
			if (depth === 0) return text.slice(start, index + 1);
		}
	}
	return undefined;
}

function matchDecisionChoiceKey(
	options: Readonly<Record<string, string>>,
	candidate: string,
): string | undefined {
	const keys = Object.keys(options);
	if (keys.includes(candidate)) return candidate;
	const lowered = candidate.toLowerCase();
	return keys.find((key) => key.toLowerCase() === lowered);
}

function clampDecisionConfidence(value: unknown): number | undefined {
	if (typeof value !== "number" || !Number.isFinite(value)) return undefined;
	return Math.min(1, Math.max(0, value));
}

function parseDecisionChoiceText(
	text: string,
	options: Readonly<Record<string, string>>,
): { readonly choice: string; readonly confidence?: number; readonly reason?: string } {
	const trimmed = text.trim();
	if (trimmed.length > 0) {
		const jsonText = extractJsonObject(trimmed) ?? trimmed;
		try {
			const parsed: unknown = JSON.parse(jsonText);
			if (isPlainObject(parsed)) {
				const rawDecision = parsed.decision ?? parsed.choice;
				if (typeof rawDecision === "string") {
					const choice = matchDecisionChoiceKey(options, rawDecision.trim());
					if (choice !== undefined) {
						const confidence = clampDecisionConfidence(parsed.confidence);
						const reason =
							typeof parsed.reason === "string" && parsed.reason.trim().length > 0
								? parsed.reason.trim()
								: undefined;
						return {
							choice,
							...(confidence === undefined ? {} : { confidence }),
							...(reason === undefined ? {} : { reason }),
						};
					}
				}
			}
		} catch {}
		const token = trimmed
			.replace(/^[`"']+/, "")
			.replace(/[`"']+$/, "")
			.trim();
		const choice = matchDecisionChoiceKey(options, token);
		if (choice !== undefined) return { choice };
	}
	throw new Error("Model response did not contain a valid decision choice");
}

function assertValidDecisionChoice(
	options: Readonly<Record<string, string>>,
	choice: string,
): void {
	if (!Object.hasOwn(options, choice)) {
		throw new Error(`Decision choice ${choice} is not one of the provided options`);
	}
}

export class LocalModelRegistry implements PluginModelRegistry {
	readonly #providers = new Map<string, PluginModelProvider>();

	registerProvider(provider: PluginModelProvider): () => void {
		if (provider.id.trim().length === 0) throw new Error("Model provider id must not be empty");
		this.#providers.set(provider.id, provider);
		return () => {
			this.#providers.delete(provider.id);
		};
	}

	getProvider(id: string): PluginModelProvider | undefined {
		return this.#providers.get(id);
	}

	listProviders(): readonly PluginModelProvider[] {
		return [...this.#providers.values()];
	}

	async listModels(query: PluginModelQuery = {}): Promise<readonly PluginModelInfo[]> {
		return collectPluginModels(this.#providers.values(), query);
	}

	async findModel(modelId: string, providerId?: string): Promise<PluginModelInfo | undefined> {
		const models = await this.listModels(providerId === undefined ? {} : { providerId });
		return models.find((model) => model.id === modelId);
	}

	async complete(request: PluginModelCompleteRequest): Promise<PluginModelCompleteResult> {
		return await completePluginModel(this.#providers, request);
	}

	async embed(request: PluginEmbeddingRequest): Promise<PluginEmbeddingResult> {
		const providers = this.#providersFor(request.modelId, "embedding");
		for (const provider of providers) {
			if (provider.embed !== undefined) return provider.embed(request);
			if (provider.embedding !== undefined) return provider.embedding.embed(request);
		}
		throw new Error(`No embedding-capable model provider for ${request.modelId ?? "default"}`);
	}

	async embedding(request: PluginEmbeddingRequest): Promise<PluginEmbeddingResult> {
		return await this.embed(request);
	}

	async transcribeAudio(
		request: PluginAudioTranscribeRequest,
	): Promise<PluginAudioTranscribeResult> {
		if (request.providerId !== undefined) {
			const explicit = this.#providers.get(request.providerId);
			if (explicit?.transcribeAudio !== undefined) return explicit.transcribeAudio(request);
			if (explicit?.audioTranscribe !== undefined) {
				return explicit.audioTranscribe.transcribeAudio(request);
			}
		}
		const providers = this.#providersFor(request.modelId, "audio.transcribe");
		for (const provider of providers) {
			if (provider.transcribeAudio !== undefined) return provider.transcribeAudio(request);
			if (provider.audioTranscribe !== undefined) {
				return provider.audioTranscribe.transcribeAudio(request);
			}
		}
		throw new Error(
			`No audio-transcribe-capable model provider for ${request.modelId ?? "default"}`,
		);
	}

	async audioTranscribe(
		request: PluginAudioTranscribeRequest,
	): Promise<PluginAudioTranscribeResult> {
		return await this.transcribeAudio(request);
	}

	async synthesizeSpeech(
		request: PluginSpeechSynthesizeRequest,
	): Promise<PluginSpeechSynthesizeResult> {
		return await synthesizeSpeechPluginModel(this.#providers, request);
	}

	async decideChoice(request: PluginDecisionChoiceRequest): Promise<PluginDecisionChoiceResult> {
		return await decideChoicePluginModel(this.#providers, request);
	}

	async generateImage(request: PluginImageGenerateRequest): Promise<PluginImageGenerateResult> {
		return await generateImagePluginModel(this.#providers, request);
	}

	async submitVideoJob(request: PluginVideoGenerateRequest): Promise<PluginVideoJobHandle> {
		return await submitVideoJobPluginModel(this.#providers, request);
	}

	async pollVideoJob(
		handle: PluginVideoJobHandle,
		signal?: AbortSignal,
	): Promise<PluginVideoJobStatus> {
		return await pollVideoJobPluginModel(this.#providers, handle, signal);
	}

	async cancelVideoJob(handle: PluginVideoJobHandle): Promise<void> {
		await cancelVideoJobPluginModel(this.#providers, handle);
	}

	#providersFor(modelId: string | undefined, capability: string): readonly PluginModelProvider[] {
		const providers = [...this.#providers.values()];
		if (modelId === undefined) return providers;
		return providers.filter((provider) => {
			const models = provider.listModels?.();
			if (models instanceof Promise) return true;
			return (
				models === undefined ||
				models.some((model) => model.id === modelId && model.capabilities.includes(capability))
			);
		});
	}
}

interface StructuralModelCollection {
	getModel?(providerId: string, modelId: string): unknown;
	getModels?(providerId: string): readonly unknown[];
	completeSimple?(
		model: unknown,
		context: {
			readonly messages: readonly unknown[];
			readonly systemPrompt?: string;
		},
		options?: {
			readonly maxTokens?: number;
			readonly signal?: AbortSignal;
			readonly temperature?: number;
		},
	): Promise<{
		readonly content?: readonly { readonly text?: string; readonly type?: string }[];
		readonly errorMessage?: string;
		readonly stopReason?: string;
	}>;
}

function messageText(content: PluginModelCompleteMessage["content"]): string {
	if (typeof content === "string") return content;
	return content
		.filter((part): part is Extract<PluginModelMessageContentPart, { readonly type: "text" }> => {
			return part.type === "text";
		})
		.map((part) => part.text)
		.join("");
}

function toPortMessages(
	messages: readonly PluginModelCompleteMessage[],
	providerId: string,
	modelId: string,
): { readonly messages: readonly unknown[]; readonly systemPrompt?: string } {
	const systemParts: string[] = [];
	const converted: unknown[] = [];
	const timestamp = Date.now();
	for (const message of messages) {
		if (message.role === "system") {
			const text = messageText(message.content).trim();
			if (text.length > 0) systemParts.push(text);
			continue;
		}
		if (message.role === "user") {
			converted.push({
				content:
					typeof message.content === "string"
						? message.content
						: message.content.map((part) => {
								if (part.type === "text") return { text: part.text, type: "text" as const };
								// The port's user content is text plus images only. A native video/audio
								// block must never be relabelled as an image, so the port path fails loudly
								// and only a provider with its own `complete` handler can serve it.
								if (part.type !== "image") {
									throw new Error(
										`Model port cannot carry a native ${part.type} content part; use a provider that implements complete`,
									);
								}
								return { data: part.data, mimeType: part.mimeType, type: "image" as const };
							}),
				role: "user" as const,
				timestamp,
			});
			continue;
		}
		converted.push({
			api: "openai-compatible",
			content: [{ text: messageText(message.content), type: "text" as const }],
			model: modelId,
			provider: providerId,
			role: "assistant" as const,
			stopReason: "stop",
			timestamp,
			usage: {
				cacheRead: 0,
				cacheWrite: 0,
				cost: { cacheRead: 0, cacheWrite: 0, input: 0, output: 0, total: 0 },
				input: 0,
				output: 0,
				totalTokens: 0,
			},
		});
	}
	const systemPrompt = systemParts.join("\n\n");
	return {
		messages: converted,
		...(systemPrompt.length > 0 ? { systemPrompt } : {}),
	};
}

async function resolveCompletionTarget(
	providers: ReadonlyMap<string, PluginModelProvider>,
	request: PluginModelCompleteRequest,
): Promise<{ readonly modelId?: string; readonly provider: PluginModelProvider }> {
	if (request.providerId !== undefined) {
		const provider = providers.get(request.providerId);
		if (provider === undefined) {
			throw new Error(`Model provider ${request.providerId} is not registered`);
		}
		if ((await provider.isConfigured?.()) === false) {
			throw new Error(`Model provider ${request.providerId} is not configured`);
		}
		if (provider.listModels !== undefined) {
			const descriptors = await provider.listModels();
			if (request.modelId !== undefined) {
				const matched = descriptors.find((descriptor) => descriptor.id === request.modelId);
				if (matched === undefined) {
					throw new Error(
						`Model ${request.modelId} is not enabled on provider ${request.providerId}`,
					);
				}
				return { modelId: matched.id, provider };
			}
			const matched =
				descriptors.find(
					(descriptor) =>
						(request.capability === undefined ||
							matchesModelCapability(descriptor, request.capability)) &&
						(request.input === undefined || (descriptor.input?.includes(request.input) ?? false)),
				) ?? descriptors[0];
			if (matched === undefined) {
				throw new Error(`Provider ${request.providerId} has no enabled matching models`);
			}
			return { modelId: matched.id, provider };
		}
		return {
			...(request.modelId === undefined ? {} : { modelId: request.modelId }),
			provider,
		};
	}

	const configuredProviders: PluginModelProvider[] = [];
	for (const provider of providers.values()) {
		if ((await provider.isConfigured?.()) === false) continue;
		configuredProviders.push(provider);
	}

	if (request.modelId !== undefined) {
		const allModels = await collectPluginModels(configuredProviders);
		const matched = allModels.find((model) => model.id === request.modelId);
		if (matched !== undefined) {
			const provider = providers.get(matched.providerId);
			if (provider !== undefined) return { modelId: matched.id, provider };
		}
		const fallback = configuredProviders.find((provider) => provider.listModels === undefined);
		if (fallback !== undefined) {
			return { modelId: request.modelId, provider: fallback };
		}
		throw new Error(`Model ${request.modelId} is not available from any configured provider`);
	}

	const matchingModels = await collectPluginModels(configuredProviders, {
		...(request.capability === undefined ? {} : { capability: request.capability }),
		...(request.input === undefined ? {} : { input: request.input }),
	});
	const firstMatch = matchingModels[0];
	if (firstMatch !== undefined) {
		const provider = providers.get(firstMatch.providerId);
		if (provider !== undefined) return { modelId: firstMatch.id, provider };
	}
	const fallback = configuredProviders.find((provider) => provider.listModels === undefined);
	if (fallback !== undefined) return { provider: fallback };
	throw new Error("No matching model is configured");
}

/** Runs a text or multimodal completion through a registered model provider and model. */
export async function completePluginModel(
	providers: ReadonlyMap<string, PluginModelProvider>,
	request: PluginModelCompleteRequest,
	options: { readonly onMessage?: (message: unknown) => void } = {},
): Promise<PluginModelCompleteResult> {
	if (request.signal?.aborted === true) {
		throw new Error("Model request aborted");
	}
	const { modelId, provider } = await resolveCompletionTarget(providers, request);
	if (provider.complete !== undefined) {
		return await provider.complete(
			{
				...request,
				...(modelId === undefined ? {} : { modelId }),
				providerId: provider.id,
			},
			options,
		);
	}
	return await completeThroughProviderPort(provider, modelId, request, options);
}

/**
 * Runs one completion through a provider's pi-ai model port.
 *
 * Exported so a provider that implements `complete` for content the port cannot express (native
 * `video` / `audio` blocks) can delegate its ordinary text/image requests here instead of
 * reimplementing port resolution and error handling.
 */
export async function completeThroughProviderPort(
	provider: PluginModelProvider,
	modelId: string | undefined,
	request: PluginModelCompleteRequest,
	options: { readonly onMessage?: (message: unknown) => void } = {},
): Promise<PluginModelCompleteResult> {
	const port = await provider.createPort(
		options.onMessage === undefined ? {} : { onMessage: options.onMessage },
	);
	const models = port.models as StructuralModelCollection | undefined;
	const targetModelId = modelId ?? port.modelId;
	const selected =
		models?.getModel?.(port.providerId, targetModelId) ??
		(modelId === undefined ? models?.getModels?.(port.providerId)?.[0] : undefined);
	if (selected === undefined || typeof models?.completeSimple !== "function") {
		throw new Error(`Model ${targetModelId} is unavailable on provider ${provider.id}`);
	}
	const response = await models.completeSimple(
		selected,
		toPortMessages(request.messages, port.providerId, targetModelId),
		{
			...(request.maxTokens === undefined ? {} : { maxTokens: request.maxTokens }),
			...(request.reasoning === undefined ? {} : { reasoning: request.reasoning }),
			...(request.signal === undefined ? {} : { signal: request.signal }),
			...(request.temperature === undefined ? {} : { temperature: request.temperature }),
		},
	);
	if (response.stopReason === "error" || response.stopReason === "aborted") {
		throw new Error(response.errorMessage ?? `Model request ${response.stopReason}`);
	}
	const text = (response.content ?? [])
		.filter(
			(part): part is { readonly text: string; readonly type: "text" } =>
				part.type === "text" && typeof part.text === "string",
		)
		.map((part) => part.text)
		.join("");
	return {
		modelId: targetModelId,
		providerId: provider.id,
		text,
	};
}

/** Runs a constrained decision choice through a registered provider or JSON completion fallback. */
export async function decideChoicePluginModel(
	providers: ReadonlyMap<string, PluginModelProvider>,
	request: PluginDecisionChoiceRequest,
	options: { readonly onMessage?: (message: unknown) => void } = {},
): Promise<PluginDecisionChoiceResult> {
	const { modelId, provider } = await resolveDecisionChoiceTarget(providers, request);
	const resolvedRequest: PluginDecisionChoiceRequest = {
		...request,
		...(modelId === undefined ? {} : { modelId }),
		providerId: provider.id,
	};
	if (provider.decideChoice !== undefined) {
		const result = await provider.decideChoice(resolvedRequest);
		assertValidDecisionChoice(request.options, result.choice);
		return result;
	}
	if (provider.decisionChoice !== undefined) {
		const result = await provider.decisionChoice.decideChoice(resolvedRequest);
		assertValidDecisionChoice(request.options, result.choice);
		return result;
	}
	const completion = await completePluginModel(
		providers,
		{
			messages: [{ content: buildDecisionChoicePrompt(request), role: "user" }],
			maxTokens: request.maxTokens ?? 512,
			reasoning: "minimal",
			temperature: 0,
			providerId: provider.id,
			...(modelId === undefined ? {} : { modelId }),
			...(request.signal === undefined ? {} : { signal: request.signal }),
		},
		options,
	);
	const decision = parseDecisionChoiceText(completion.text, request.options);
	return {
		choice: decision.choice,
		modelId: completion.modelId,
		providerId: completion.providerId,
		...(decision.confidence === undefined ? {} : { confidence: decision.confidence }),
		...(decision.reason === undefined ? {} : { reason: decision.reason }),
	};
}

function matchesModelCapability(descriptor: PluginModelDescriptor, capability: string): boolean {
	return (
		descriptor.capabilities.includes(capability) ||
		(capability === MODEL_CAPABILITIES.decisionFast && isVisionChatModel(descriptor))
	);
}

export async function collectPluginModels(
	providers: Iterable<PluginModelProvider>,
	query: PluginModelQuery = {},
): Promise<readonly PluginModelInfo[]> {
	const models: PluginModelInfo[] = [];
	for (const provider of providers) {
		if (query.providerId !== undefined && provider.id !== query.providerId) continue;
		try {
			if ((await provider.isConfigured?.()) === false) continue;
		} catch {
			continue;
		}
		let descriptors: readonly PluginModelDescriptor[];
		try {
			descriptors = (await provider.listModels?.()) ?? [];
		} catch {
			continue;
		}
		const seen = new Set<string>();
		for (const descriptor of descriptors) {
			if (descriptor.id.trim().length === 0 || seen.has(descriptor.id)) continue;
			seen.add(descriptor.id);
			if (query.capability !== undefined && !matchesModelCapability(descriptor, query.capability)) {
				continue;
			}
			if (query.input !== undefined && !descriptor.input?.includes(query.input)) continue;
			models.push({ ...descriptor, providerId: provider.id });
		}
	}
	return models;
}
