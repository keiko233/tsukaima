import { createOpenAICompatibleModelPort } from "@tsukaima/core";
import { completeThroughProviderPort } from "@tsukaima/sdk";
import type {
	PluginContext,
	PluginDecisionChoiceRequest,
	PluginDecisionChoiceResult,
	PluginGeneratedImage,
	PluginImageGenerateRequest,
	PluginImageGenerateResult,
	PluginModelCompleteMessage,
	PluginModelCompleteRequest,
	PluginModelCompleteResult,
	PluginModelMessageContentPart,
	PluginModelProvider,
	PluginVideoGenerateRequest,
	PluginVideoJobHandle,
	PluginVideoJobStatus,
	TsukaimaPlugin,
} from "@tsukaima/sdk";
import { z } from "zod";
import {
	modelCapabilities,
	readOpenAiCompatibleConnection,
	readOpenAiCompatibleProfiles,
	resolveModelApiMode,
	resolveOpenAiCompatibleProfiles,
	toPluginModelDescriptor,
	type ReadOpenAiCompatibleProfile,
} from "./config.ts";
import { discoverOpenAiCompatibleModels } from "./discovery.ts";
import { openAiCompatibleManifest } from "./manifest.ts";

export {
	OPENAI_COMPATIBLE_DISCOVER_RPC,
	OPENAI_COMPATIBLE_PLUGIN_ID,
	OPENAI_COMPATIBLE_PROVIDER_ID,
} from "./manifest.ts";
export {
	createOpenAiCompatibleModel,
	modelCapabilities,
	modelInputModalities,
	openAiCompatibleApiModeSchema,
	openAiCompatibleClassifierApiSchema,
	openAiCompatibleConfigSchema,
	openAiCompatibleModelSchema,
	openAiCompatibleModelTypeSchema,
	openAiCompatibleProfileSchema,
	openAiCompatibleProviderIdForProfile,
	openAiCompatibleReasoningLevelSchema,
	readOpenAiCompatibleModels,
	readOpenAiCompatibleProfiles,
	resolveModelApiMode,
	resolveOpenAiCompatibleConfig,
	resolveOpenAiCompatibleProfiles,
	toPluginModelDescriptor,
} from "./config.ts";
export type {
	OpenAiCompatibleApiMode,
	OpenAiCompatibleClassifierApi,
	OpenAiCompatibleConfig,
	OpenAiCompatibleModel,
	OpenAiCompatibleModelType,
	OpenAiCompatibleProfile,
	OpenAiCompatibleReasoningLevel,
	OpenAiCompatibleThinkingLevelMap,
	ReadOpenAiCompatibleProfile,
	ResolvedOpenAiCompatibleConfig,
	ResolvedOpenAiCompatibleProfile,
} from "./config.ts";
export { discoverOpenAiCompatibleModels, syncOpenAiCompatibleModels } from "./discovery.ts";
export type { SyncOpenAiCompatibleModelsResult } from "./discovery.ts";

const discoverInputSchema = z
	.object({
		apiKey: z.string().min(1).optional(),
		baseUrl: z.string().url().optional(),
		probeEmbeddings: z.boolean().optional(),
		profileId: z.string().trim().min(1).optional(),
	})
	.optional();

interface RuntimeState {
	readonly providers: Map<string, () => void>;
	readonly settingsUnsubscribers: Set<() => void>;
}

interface ImageResponseItem {
	readonly b64_json?: string;
	readonly revised_prompt?: string;
	readonly url?: string;
}

const runtimeStates = new WeakMap<object, RuntimeState>();

function runtimeState(context: PluginContext): RuntimeState {
	const existing = runtimeStates.get(context);
	if (existing !== undefined) return existing;
	const state: RuntimeState = {
		providers: new Map(),
		settingsUnsubscribers: new Set(),
	};
	runtimeStates.set(context, state);
	return state;
}

async function readPluginSettings(context: PluginContext): Promise<Record<string, unknown>> {
	return ((await context.settings?.get()) ?? {}) as Record<string, unknown>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

interface DecidedChoice {
	readonly choice: string;
	readonly confidence?: number;
	readonly reason?: string;
}

function clampConfidence(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value)
		? Math.min(1, Math.max(0, value))
		: undefined;
}

/**
 * Constrained choice through a TypeSafe System One classifier (`/systemone`, the Magpie shape).
 * A model declared for this API gets the exact decision protocol instead of a JSON prompt.
 */
async function requestSystemOneChoice(
	baseUrl: string,
	apiKey: string,
	modelId: string,
	request: PluginDecisionChoiceRequest,
	options: Readonly<Record<string, string>>,
): Promise<DecidedChoice | undefined> {
	const response = await fetch(`${baseUrl}/systemone`, {
		body: JSON.stringify({
			model: modelId,
			questions: {
				routing: { criteria: options, instructions: request.instructions, type: "choice" },
			},
			state: request.context,
		}),
		headers: { "content-type": "application/json", authorization: `Bearer ${apiKey}` },
		method: "POST",
		...(request.signal === undefined ? {} : { signal: request.signal }),
	});
	if (!response.ok) {
		// A gateway that lists a classifier model but does not serve `/systemone` must still be
		// able to decide through a chat completion, so fall through instead of failing the turn.
		return undefined;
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

/** Constrained choice through a chat completion that must answer with one option key as JSON. */
async function requestChatCompletionChoice(
	baseUrl: string,
	apiKey: string,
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
	const response = await fetch(`${baseUrl}/chat/completions`, {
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
		headers: { "content-type": "application/json", authorization: `Bearer ${apiKey}` },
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

/** Reads the first JSON object in a decision answer, tolerating prose and code fences. */
function parseDecisionJson(text: string, optionKeys: readonly string[]): DecidedChoice | undefined {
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

/**
 * True when one message carries a native `video` or `audio` content part. Those parts are outside
 * what the pi-ai model port can express (its user content is text plus images only), so the
 * provider has to serialize the request itself instead of routing it through `createPort`.
 */
function hasNativeMediaPart(messages: readonly PluginModelCompleteMessage[]): boolean {
	return messages.some(
		(message) =>
			typeof message.content !== "string" &&
			message.content.some((part) => part.type === "video" || part.type === "audio"),
	);
}

/** One OpenAI-compatible chat content block for a plugin content part. */
function toWireContentBlock(part: PluginModelMessageContentPart): Record<string, unknown> {
	if (part.type === "text") return { text: part.text, type: "text" };
	if (part.type === "image") {
		return { image_url: { url: `data:${part.mimeType};base64,${part.data}` }, type: "image_url" };
	}
	if (part.type === "video") {
		return { type: "video_url", video_url: { url: `data:${part.mimeType};base64,${part.data}` } };
	}
	return {
		input_audio: { data: part.data, format: audioFormatFor(part.mimeType) },
		type: "input_audio",
	};
}

/** Upstream `input_audio.format` value for an audio MIME type. */
function audioFormatFor(mimeType: string): string {
	const subtype = mimeType.split("/").at(-1) ?? "";
	switch (subtype.toLowerCase()) {
		case "mpeg":
		case "mp3":
			return "mp3";
		case "wav":
		case "x-wav":
		case "wave":
			return "wav";
		case "ogg":
		case "opus":
			return "ogg";
		default:
			return subtype.toLowerCase() || "wav";
	}
}

function toWireMessages(
	messages: readonly PluginModelCompleteMessage[],
): readonly Record<string, unknown>[] {
	return messages.map((message) => ({
		content:
			typeof message.content === "string"
				? message.content
				: message.content.map(toWireContentBlock),
		role: message.role,
	}));
}

/**
 * Chat completion for a request carrying native video/audio blocks. The upstream gateway decides
 * whether it accepts the dialect; a rejection surfaces as a thrown error so the caller can fall
 * back to keyframe extraction or transcription.
 */
async function requestNativeMediaCompletion(
	baseUrl: string,
	apiKey: string,
	modelId: string,
	request: PluginModelCompleteRequest,
): Promise<string> {
	const response = await fetch(`${baseUrl}/chat/completions`, {
		body: JSON.stringify({
			messages: toWireMessages(request.messages),
			model: modelId,
			...(request.maxTokens === undefined ? {} : { max_tokens: request.maxTokens }),
			...(request.temperature === undefined ? {} : { temperature: request.temperature }),
		}),
		headers: { "content-type": "application/json", authorization: `Bearer ${apiKey}` },
		method: "POST",
		...(request.signal === undefined ? {} : { signal: request.signal }),
	});
	if (!response.ok) {
		const detail = (await response.text().catch(() => "")).slice(0, 500);
		throw new Error(
			`Media completion failed with ${response.status}${detail.length === 0 ? "" : `: ${detail}`}`,
		);
	}
	const payload = (await response.json()) as {
		readonly choices?: readonly { readonly message?: { readonly content?: string | null } }[];
	};
	return payload.choices?.[0]?.message?.content ?? "";
}

function createProvider(
	context: PluginContext,
	profile: ReadOpenAiCompatibleProfile,
): PluginModelProvider {
	const providerId = profile.providerId;
	const baseUrl = profile.baseUrl.trim();
	const apiKey = profile.apiKey ?? "";
	const enabledModels = profile.models.filter((model) => model.enabled);
	const configured = baseUrl.length > 0 && apiKey.trim().length > 0 && enabledModels.length > 0;

	return {
		id: providerId,
		async isConfigured() {
			return configured;
		},
		async listModels() {
			return configured
				? enabledModels.map((model) => toPluginModelDescriptor(model, profile))
				: [];
		},
		async complete(
			request: PluginModelCompleteRequest,
			options: { readonly onMessage?: (message: unknown) => void } = {},
		): Promise<PluginModelCompleteResult> {
			// Native video/audio blocks cannot travel through the pi-ai port, so this handler only
			// takes over for those requests. Everything else keeps the port's own streaming and
			// usage accounting.
			if (!hasNativeMediaPart(request.messages)) {
				return await completeThroughProviderPort(this, request.modelId, request, options);
			}
			const startedAt = performance.now();
			if (!configured) throw new Error("OpenAI-compatible provider is not configured");
			const model =
				enabledModels.find((candidate) => candidate.id === request.modelId) ??
				enabledModels.find((candidate) => candidate.supportsVideoInput || candidate.supportsAudio);
			if (model === undefined) {
				throw new Error("No enabled media-input model is configured");
			}
			const text = await requestNativeMediaCompletion(
				baseUrl.replace(/\/$/u, ""),
				apiKey,
				model.id,
				request,
			);
			context.logger.debug("OpenAI-compatible native media completion completed", {
				durationMs: Math.round(performance.now() - startedAt),
				modelId: model.id,
				providerId,
				textChars: text.length,
			});
			return { modelId: model.id, providerId, text };
		},
		async embed(request) {
			const startedAt = performance.now();
			if (!configured) throw new Error("OpenAI-compatible provider is not configured");
			const model =
				enabledModels.find(
					(candidate) =>
						candidate.id === request.modelId && modelCapabilities(candidate).includes("embedding"),
				) ?? enabledModels.find((candidate) => modelCapabilities(candidate).includes("embedding"));
			if (model === undefined) {
				throw new Error("No enabled embedding model is configured");
			}
			context.logger.trace("OpenAI-compatible embedding request", {
				modelId: model.id,
				providerId,
				textCount: request.texts.length,
				textPreviewLength: request.texts.reduce((total, text) => total + text.length, 0),
			});
			let response: Response;
			try {
				response = await fetch(`${baseUrl.replace(/\/$/u, "")}/embeddings`, {
					body: JSON.stringify({ input: request.texts, model: model.id }),
					headers: {
						"content-type": "application/json",
						authorization: `Bearer ${apiKey}`,
					},
					method: "POST",
				});
			} catch (error) {
				context.logger.error("OpenAI-compatible embedding request failed", {
					durationMs: Math.round(performance.now() - startedAt),
					modelId: model.id,
					providerId,
					error,
				});
				throw error;
			}
			if (!response.ok) {
				context.logger.warn("OpenAI-compatible embedding request rejected", {
					durationMs: Math.round(performance.now() - startedAt),
					modelId: model.id,
					providerId,
					status: response.status,
				});
				throw new Error(`Embedding request failed with ${response.status}`);
			}
			const payload = (await response.json()) as {
				data?: readonly { readonly embedding?: readonly number[] }[];
			};
			const vectors = (payload.data ?? []).map((item) => item.embedding ?? []);
			context.logger.debug("OpenAI-compatible embedding completed", {
				count: request.texts.length,
				durationMs: Math.round(performance.now() - startedAt),
				modelId: model.id,
				providerId,
				vectorCount: vectors.length,
			});
			return {
				modelId: model.id,
				providerId,
				vectors,
			};
		},
		async transcribeAudio(request) {
			const startedAt = performance.now();
			if (!configured) throw new Error("OpenAI-compatible provider is not configured");
			const model =
				enabledModels.find(
					(candidate) =>
						candidate.id === request.modelId &&
						modelCapabilities(candidate).includes("audio.transcribe"),
				) ??
				enabledModels.find((candidate) =>
					modelCapabilities(candidate).includes("audio.transcribe"),
				);
			if (model === undefined) {
				throw new Error("No enabled audio-transcribe model is configured");
			}
			const form = new FormData();
			form.set("model", model.id);
			const bytes =
				typeof request.audio === "string"
					? new TextEncoder().encode(request.audio)
					: request.audio instanceof ArrayBuffer
						? new Uint8Array(request.audio)
						: request.audio;
			const mimeType = request.mimeType ?? "application/octet-stream";
			form.set("file", new Blob([bytes], { type: mimeType }), "audio");
			context.logger.trace("OpenAI-compatible transcription request", {
				bytes: bytes.byteLength,
				mimeType,
				modelId: model.id,
				providerId,
			});
			let response: Response;
			try {
				response = await fetch(`${baseUrl.replace(/\/$/u, "")}/audio/transcriptions`, {
					body: form,
					headers: { authorization: `Bearer ${apiKey}` },
					method: "POST",
				});
			} catch (error) {
				context.logger.error("OpenAI-compatible transcription request failed", {
					durationMs: Math.round(performance.now() - startedAt),
					modelId: model.id,
					providerId,
					error,
				});
				throw error;
			}
			if (!response.ok) {
				context.logger.warn("OpenAI-compatible transcription request rejected", {
					durationMs: Math.round(performance.now() - startedAt),
					modelId: model.id,
					providerId,
					status: response.status,
				});
				throw new Error(`Audio transcription failed with ${response.status}`);
			}
			const payload = (await response.json()) as {
				language?: string;
				text?: string;
			};
			const text = payload.text ?? "";
			context.logger.debug("OpenAI-compatible transcription completed", {
				durationMs: Math.round(performance.now() - startedAt),
				language: payload.language,
				modelId: model.id,
				providerId,
				textChars: text.length,
			});
			return {
				...(payload.language === undefined ? {} : { language: payload.language }),
				modelId: model.id,
				providerId,
				text,
			};
		},
		async decideChoice(request: PluginDecisionChoiceRequest): Promise<PluginDecisionChoiceResult> {
			const startedAt = performance.now();
			if (!configured) throw new Error("OpenAI-compatible provider is not configured");
			const supportsDecision = (candidate: (typeof enabledModels)[number]): boolean =>
				modelCapabilities(candidate).includes("decision.choice");
			const model =
				enabledModels.find(
					(candidate) => candidate.id === request.modelId && supportsDecision(candidate),
				) ?? enabledModels.find(supportsDecision);
			if (model === undefined) {
				throw new Error("No enabled decision model is configured");
			}
			const normalizedBaseUrl = baseUrl.replace(/\/$/u, "");
			const options = request.options;
			const optionKeys = Object.keys(options);
			if (optionKeys.length === 0) throw new Error("Decision request has no options");
			context.logger.trace("OpenAI-compatible decision request", {
				modelId: model.id,
				optionCount: optionKeys.length,
				providerId,
			});

			const systemOne =
				model.classifierApi === "typesafe-system-one"
					? await requestSystemOneChoice(normalizedBaseUrl, apiKey, model.id, request, options)
					: undefined;
			const decided =
				systemOne ??
				(await requestChatCompletionChoice(normalizedBaseUrl, apiKey, model.id, request, options));
			context.logger.debug("OpenAI-compatible decision completed", {
				durationMs: Math.round(performance.now() - startedAt),
				modelId: model.id,
				providerId,
			});
			return {
				choice: decided.choice,
				modelId: model.id,
				providerId,
				...(decided.confidence === undefined ? {} : { confidence: decided.confidence }),
				...(decided.reason === undefined ? {} : { reason: decided.reason }),
			};
		},
		async generateImage(request: PluginImageGenerateRequest): Promise<PluginImageGenerateResult> {
			const startedAt = performance.now();
			if (!configured) throw new Error("OpenAI-compatible provider is not configured");
			const supportsImage = (candidate: (typeof enabledModels)[number]): boolean => {
				const capabilities = modelCapabilities(candidate);
				return capabilities.includes("image.generate") || capabilities.includes("image.edit");
			};
			const model =
				enabledModels.find(
					(candidate) => candidate.id === request.modelId && supportsImage(candidate),
				) ?? enabledModels.find(supportsImage);
			if (model === undefined) {
				throw new Error("No enabled image-generation model is configured");
			}
			const normalizedBaseUrl = baseUrl.replace(/\/$/u, "");
			const referenceImages = request.referenceImages ?? [];
			const usesReferenceImages = referenceImages.length > 0;
			context.logger.trace("OpenAI-compatible image request", {
				count: request.count,
				modelId: model.id,
				providerId,
				referenceCount: referenceImages.length,
				size: request.size,
			});
			let response: Response;
			try {
				if (usesReferenceImages) {
					// Magpie-style gateways take reference images as a JSON `images` array of data URLs
					// on `/images/generations`; OpenAI takes multipart files on `/images/edits`. The
					// model decides which one to try first, and a rejected edit falls back to the
					// JSON form so an endpoint that only speaks one of the two still works.
					const editForm = new FormData();
					editForm.set("model", model.id);
					editForm.set("prompt", request.prompt);
					if (request.count !== undefined && request.count > 0) {
						editForm.set("n", String(request.count));
					}
					if (request.size !== undefined) editForm.set("size", request.size);
					editForm.set("response_format", "b64_json");
					for (const reference of referenceImages) {
						editForm.append(
							"image",
							new Blob([reference.bytes], { type: reference.mimeType }),
							"image",
						);
					}
					response = await fetch(`${normalizedBaseUrl}/images/edits`, {
						body: editForm,
						headers: { authorization: `Bearer ${apiKey}` },
						method: "POST",
						...(request.signal === undefined ? {} : { signal: request.signal }),
					});
					if (!response.ok) {
						context.logger.debug("OpenAI-compatible image edit rejected; retrying as JSON", {
							modelId: model.id,
							providerId,
							status: response.status,
						});
						response = await fetch(`${normalizedBaseUrl}/images/generations`, {
							body: JSON.stringify({
								model: model.id,
								prompt: request.prompt,
								images: referenceImages.map(
									(reference) =>
										`data:${reference.mimeType};base64,${Buffer.from(reference.bytes).toString("base64")}`,
								),
								...(request.count === undefined || request.count <= 0 ? {} : { n: request.count }),
								...(request.size === undefined ? {} : { size: request.size }),
								response_format: "b64_json",
							}),
							headers: {
								"content-type": "application/json",
								authorization: `Bearer ${apiKey}`,
							},
							method: "POST",
							...(request.signal === undefined ? {} : { signal: request.signal }),
						});
					}
				} else {
					response = await fetch(`${normalizedBaseUrl}/images/generations`, {
						body: JSON.stringify({
							model: model.id,
							prompt: request.prompt,
							...(request.count === undefined || request.count <= 0 ? {} : { n: request.count }),
							...(request.size === undefined ? {} : { size: request.size }),
							response_format: "b64_json",
						}),
						headers: {
							"content-type": "application/json",
							authorization: `Bearer ${apiKey}`,
						},
						method: "POST",
						...(request.signal === undefined ? {} : { signal: request.signal }),
					});
				}
			} catch (error) {
				context.logger.error("OpenAI-compatible image request failed", {
					durationMs: Math.round(performance.now() - startedAt),
					modelId: model.id,
					providerId,
					error,
				});
				throw error;
			}
			if (!response.ok) {
				context.logger.warn("OpenAI-compatible image request rejected", {
					durationMs: Math.round(performance.now() - startedAt),
					modelId: model.id,
					providerId,
					status: response.status,
				});
				throw new Error(`Image generation request failed with ${response.status}`);
			}
			const payload = (await response.json()) as {
				readonly data?: readonly ImageResponseItem[];
			};
			const images: PluginGeneratedImage[] = [];
			for (const item of payload.data ?? []) {
				const revisedPrompt =
					item.revised_prompt === undefined ? {} : { revisedPrompt: item.revised_prompt };
				if (typeof item.b64_json === "string" && item.b64_json.length > 0) {
					images.push({
						...revisedPrompt,
						bytes: Uint8Array.from(Buffer.from(item.b64_json, "base64")),
						mimeType: "image/png",
					});
					continue;
				}
				if (typeof item.url === "string" && item.url.length > 0) {
					images.push({ ...revisedPrompt, mimeType: "image/png", url: item.url });
				}
			}
			context.logger.debug("OpenAI-compatible image request completed", {
				durationMs: Math.round(performance.now() - startedAt),
				imageCount: images.length,
				modelId: model.id,
				providerId,
			});
			return { images, modelId: model.id, providerId };
		},
		async submitVideoJob(request: PluginVideoGenerateRequest): Promise<PluginVideoJobHandle> {
			const startedAt = performance.now();
			if (!configured) throw new Error("OpenAI-compatible provider is not configured");
			const supportsVideo = (candidate: (typeof enabledModels)[number]): boolean => {
				const capabilities = modelCapabilities(candidate);
				return (
					capabilities.includes("video.generate") || capabilities.includes("video.image2video")
				);
			};
			const model =
				enabledModels.find(
					(candidate) => candidate.id === request.modelId && supportsVideo(candidate),
				) ?? enabledModels.find(supportsVideo);
			if (model === undefined) {
				throw new Error("No enabled video-generation model is configured");
			}
			const normalizedBaseUrl = baseUrl.replace(/\/$/u, "");
			context.logger.trace("OpenAI-compatible video submission", {
				aspectRatio: request.aspectRatio,
				durationSeconds: request.durationSeconds,
				modelId: model.id,
				providerId,
				resolution: request.resolution,
			});
			let response: Response;
			try {
				response = await fetch(`${normalizedBaseUrl}/videos`, {
					body: JSON.stringify({
						model: model.id,
						prompt: request.prompt,
						...(request.resolution === undefined ? {} : { resolution: request.resolution }),
						...(request.aspectRatio === undefined ? {} : { aspect_ratio: request.aspectRatio }),
						...(request.durationSeconds === undefined ? {} : { seconds: request.durationSeconds }),
						...(request.seed === undefined ? {} : { seed: request.seed }),
					}),
					headers: {
						"content-type": "application/json",
						authorization: `Bearer ${apiKey}`,
					},
					method: "POST",
					...(request.signal === undefined ? {} : { signal: request.signal }),
				});
			} catch (error) {
				context.logger.error("OpenAI-compatible video submission failed", {
					durationMs: Math.round(performance.now() - startedAt),
					modelId: model.id,
					providerId,
					error,
				});
				throw error;
			}
			if (!response.ok) {
				context.logger.warn("OpenAI-compatible video submission rejected", {
					durationMs: Math.round(performance.now() - startedAt),
					modelId: model.id,
					providerId,
					status: response.status,
				});
				throw new Error(`Video generation submission failed with ${response.status}`);
			}
			const payload = (await response.json()) as {
				readonly id?: unknown;
				readonly status?: unknown;
			};
			if (typeof payload.id !== "string" || payload.id.length === 0) {
				throw new Error("Video generation submission returned no job id");
			}
			context.logger.debug("OpenAI-compatible video job submitted", {
				durationMs: Math.round(performance.now() - startedAt),
				jobId: payload.id,
				modelId: model.id,
				providerId,
				status: typeof payload.status === "string" ? payload.status : undefined,
			});
			return {
				providerId,
				modelId: model.id,
				jobId: payload.id,
				pollAfterMs: 3_000,
			};
		},
		async pollVideoJob(
			handle: PluginVideoJobHandle,
			signal?: AbortSignal,
		): Promise<PluginVideoJobStatus> {
			const startedAt = performance.now();
			if (!configured) throw new Error("OpenAI-compatible provider is not configured");
			const normalizedBaseUrl = baseUrl.replace(/\/$/u, "");
			let response: Response;
			try {
				response = await fetch(`${normalizedBaseUrl}/videos/${encodeURIComponent(handle.jobId)}`, {
					headers: { authorization: `Bearer ${apiKey}` },
					method: "GET",
					...(signal === undefined ? {} : { signal }),
				});
			} catch (error) {
				context.logger.error("OpenAI-compatible video status request failed", {
					durationMs: Math.round(performance.now() - startedAt),
					jobId: handle.jobId,
					providerId,
					error,
				});
				throw error;
			}
			if (!response.ok) {
				context.logger.warn("OpenAI-compatible video status request rejected", {
					durationMs: Math.round(performance.now() - startedAt),
					jobId: handle.jobId,
					providerId,
					status: response.status,
				});
				throw new Error(`Video generation status request failed with ${response.status}`);
			}
			const payload = (await response.json()) as {
				readonly b64_json?: string;
				readonly error?: { readonly message?: string };
				readonly mime_type?: string;
				readonly progress?: number;
				readonly status?: string;
				readonly url?: string;
				readonly video_url?: string;
			};
			const status = (payload.status ?? "").toLowerCase();
			const progress = typeof payload.progress === "number" ? payload.progress : undefined;
			if (status === "queued" || status === "pending") {
				return {
					status: "queued",
					...(progress ? { progress } : {}),
					pollAfterMs: 3_000,
				};
			}
			if (status === "in_progress" || status === "running" || status === "processing") {
				return {
					status: "running",
					...(progress ? { progress } : {}),
					pollAfterMs: 3_000,
				};
			}
			if (status === "failed" || status === "cancelled" || status === "canceled") {
				return {
					status: "failed",
					error: payload.error?.message ?? "Video generation failed",
				};
			}
			if (status === "completed" || status === "succeeded") {
				const url = payload.url ?? payload.video_url;
				const bytes =
					typeof payload.b64_json === "string" && payload.b64_json.length > 0
						? Uint8Array.from(Buffer.from(payload.b64_json, "base64"))
						: undefined;
				context.logger.debug("OpenAI-compatible video job completed", {
					durationMs: Math.round(performance.now() - startedAt),
					hasBytes: bytes !== undefined,
					hasUrl: url !== undefined,
					jobId: handle.jobId,
					providerId,
				});
				return {
					status: "succeeded",
					video: {
						...(bytes === undefined ? {} : { bytes }),
						...(url === undefined ? {} : { url }),
						mimeType: payload.mime_type ?? "video/mp4",
					},
				};
			}
			throw new Error(`Unexpected video generation status: ${payload.status ?? "unknown"}`);
		},
		async createPort(options = {}) {
			if (!configured) throw new Error("OpenAI-compatible provider is not configured");
			const portLogger = context.logger.child?.("openai") ?? context.logger;
			const profileApiMode = profile.apiMode;
			const port = createOpenAICompatibleModelPort(
				{
					apiKey,
					baseUrl,
					logger: portLogger,
					...(options.onMessage === undefined
						? {}
						: {
								onMessage: (message) => {
									options.onMessage?.(message);
								},
							}),
					providerId,
					...(profileApiMode === "inherit" ? {} : { api: profileApiMode }),
				},
				enabledModels.map((model) => {
					const apiMode = resolveModelApiMode(model, profileApiMode);
					return {
						capabilities: modelCapabilities(model),
						contextWindow: model.contextWindow,
						defaultReasoningLevel: model.defaultReasoningLevel,
						inputModalities: model.supportsImage ? ["text", "image"] : ["text"],
						maxOutputTokens: model.maxOutputTokens,
						modelId: model.id,
						...(model.name === undefined ? {} : { name: model.name }),
						reasoningLevels: model.reasoningLevels,
						supportsReasoning: model.supportsReasoning,
						supportsTools: model.supportsTools,
						...(apiMode === "inherit" ? {} : { api: apiMode }),
						...(model.thinkingLevelMap === undefined
							? {}
							: { thinkingLevelMap: model.thinkingLevelMap }),
						...(model.temperature === undefined ? {} : { temperature: model.temperature }),
						...(model.topP === undefined ? {} : { topP: model.topP }),
						...(model.stop === undefined ? {} : { stop: model.stop }),
						...(model.requestTimeoutMs === undefined
							? {}
							: { requestTimeoutMs: model.requestTimeoutMs }),
					};
				}),
			);
			context.logger.debug("OpenAI-compatible model port created", {
				baseUrl,
				defaultModelId: port.modelId,
				modelCount: enabledModels.length,
				providerId,
			});
			return port;
		},
	};
}

/**
 * Reconciles the host model registry with the current settings. Providers are unregistered
 * before re-registering so a settings change never trips the host's duplicate-id guard.
 */
function syncProviders(context: PluginContext, raw: Record<string, unknown>): void {
	const state = runtimeState(context);
	const desired = new Map<string, ReadOpenAiCompatibleProfile>();
	for (const profile of resolveOpenAiCompatibleProfiles(raw)) {
		desired.set(profile.providerId, profile);
	}
	const defaultProfile = readOpenAiCompatibleProfiles(raw).find(
		(profile) => profile.id === "default" && profile.enabled,
	);
	if (defaultProfile !== undefined && !desired.has(defaultProfile.providerId)) {
		desired.set(defaultProfile.providerId, defaultProfile);
	}
	for (const [providerId, unregister] of state.providers) {
		if (desired.has(providerId)) continue;
		unregister();
		state.providers.delete(providerId);
	}
	for (const profile of desired.values()) {
		state.providers.get(profile.providerId)?.();
		state.providers.delete(profile.providerId);
		const unregister = context.models.registerProvider(createProvider(context, profile));
		state.providers.set(profile.providerId, unregister);
	}
}

/**
 * A model provider plugin. It registers a factory rather than a live port so the host can
 * decide when to build the model catalog and can inject usage accounting.
 */
export const openAiCompatiblePlugin: TsukaimaPlugin = {
	manifest: openAiCompatibleManifest,
	async prepare(context) {
		const state = runtimeState(context);
		syncProviders(context, await readPluginSettings(context));
		const unsubscribe = context.settings?.onChange((value) => {
			syncProviders(context, isRecord(value) ? value : {});
		});
		if (unsubscribe !== undefined) state.settingsUnsubscribers.add(unsubscribe);
		context.logger.info("OpenAI-compatible provider registered", {
			providers: state.providers.size,
		});
	},
	async setup(context) {
		const report = async (value?: Record<string, unknown>): Promise<void> => {
			const raw = value ?? (await readPluginSettings(context));
			const profiles = resolveOpenAiCompatibleProfiles(raw);
			if (profiles.length === 0) {
				context.logger.debug("OpenAI-compatible settings refreshed", { configured: false });
				context.ui.setStatus({
					code: "status_unconfigured",
					level: "unknown",
					summary: "Provider credentials or enabled models are incomplete",
				});
				return;
			}
			const defaultProfile = profiles.find((profile) => profile.id === "default") ?? profiles[0];
			if (defaultProfile === undefined) return;
			const enabledModels = profiles.reduce(
				(total, profile) => total + profile.enabledModels.length,
				0,
			);
			const savedModels = profiles.reduce((total, profile) => total + profile.models.length, 0);
			context.logger.debug("OpenAI-compatible settings refreshed", {
				baseUrl: defaultProfile.baseUrl,
				configured: true,
				enabledModels,
				profiles: profiles.length,
			});
			context.ui.setStatus({
				code: "status_configured",
				details: { baseUrl: defaultProfile.baseUrl, profiles: profiles.length },
				level: "ok",
				metrics: {
					enabled: enabledModels,
					model: defaultProfile.enabledModels[0]?.id ?? "—",
					profiles: profiles.length,
					total: savedModels,
				},
				summary:
					profiles.length === 1
						? (defaultProfile.enabledModels[0]?.id ?? "Provider configured")
						: `${profiles.length} endpoints · ${enabledModels} models`,
			});
		};
		await report();
		const state = runtimeState(context);
		const unsubscribe = context.settings?.onChange((value) => {
			void report(isRecord(value) ? value : {});
		});
		if (unsubscribe !== undefined) state.settingsUnsubscribers.add(unsubscribe);
		context.rpc.register("models.discover", async (input) => {
			const startedAt = performance.now();
			const parsed = discoverInputSchema.parse(input);
			const raw = await readPluginSettings(context);
			const stored = readOpenAiCompatibleConnection(raw);
			const profileApiKeys = isRecord(raw.profileApiKeys) ? raw.profileApiKeys : {};
			const profileId = parsed?.profileId;
			const selectedProfile =
				profileId === undefined
					? undefined
					: readOpenAiCompatibleProfiles(raw).find((profile) => profile.id === profileId);
			const profileApiKey = profileId === undefined ? undefined : profileApiKeys[profileId];
			const baseUrl = parsed?.baseUrl ?? selectedProfile?.baseUrl ?? stored.baseUrl;
			const apiKey =
				parsed?.apiKey ??
				(typeof profileApiKey === "string" ? profileApiKey : undefined) ??
				stored.apiKey;
			if (baseUrl === undefined || apiKey === undefined) {
				throw new Error("Base URL and API key are required before discovering models");
			}
			context.logger.debug("OpenAI-compatible model discovery started", { baseUrl });
			const result = await discoverOpenAiCompatibleModels({
				apiKey,
				baseUrl,
				logger: context.logger.child?.("discovery") ?? context.logger,
				...(parsed?.probeEmbeddings === undefined
					? {}
					: { probeEmbeddings: parsed.probeEmbeddings }),
			});
			context.logger.debug("OpenAI-compatible model discovery completed", {
				baseUrl,
				discoveredCount: result.models.length,
				durationMs: Math.round(performance.now() - startedAt),
			});
			return result;
		});
		context.logger.info("OpenAI-compatible plugin ready");
	},
	teardown(context) {
		const state = runtimeState(context);
		for (const unregister of state.providers.values()) unregister();
		state.providers.clear();
		for (const unsubscribe of state.settingsUnsubscribers) unsubscribe();
		state.settingsUnsubscribers.clear();
		runtimeStates.delete(context);
		context.logger.info("OpenAI-compatible plugin stopped");
		context.ui.setStatus(null);
	},
};

export default openAiCompatiblePlugin;
