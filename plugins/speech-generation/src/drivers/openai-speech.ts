import {
	MODEL_CAPABILITIES,
	type PluginModelRegistry,
	type PluginRoutingPolicy,
	type PluginSpeechReferenceAudio,
} from "@tsukaima/sdk";
import {
	estimateAudioDurationMs,
	MIME_BY_SPEECH_FORMAT,
	withTimeoutSignal,
	type SpeechBackendDriver,
	type SpeechDriverOutput,
	type SpeechDriverSynthesizeInput,
} from "./types.ts";

function buildEmotionInstructions(
	emotion: string | undefined,
	template: string | undefined,
): string | undefined {
	if (template !== undefined && template.trim().length > 0) {
		return emotion === undefined
			? template.trim()
			: template.trim().replaceAll("{emotion}", emotion);
	}
	if (emotion === undefined || emotion === "neutral") return undefined;
	return `Speak naturally with a ${emotion} emotional tone.`;
}

function buildReferenceList(
	input: SpeechDriverSynthesizeInput,
): readonly PluginSpeechReferenceAudio[] | undefined {
	const activeRef = input.emotionRef ?? input.primaryRef;
	if (activeRef === undefined) return undefined;
	return [
		{
			audio: activeRef.bytes,
			language: activeRef.clip.language,
			mimeType: activeRef.mimeType,
			promptText: activeRef.clip.promptText,
			...(activeRef.sha256 === undefined ? {} : { sha256: activeRef.sha256 }),
		},
	];
}

export function createModelRegistrySpeechDriver(options: {
	readonly models: PluginModelRegistry;
	readonly routingPolicies: () => readonly PluginRoutingPolicy[];
}): SpeechBackendDriver {
	return {
		kind: "model-registry",
		supportsInlineTags: false,
		async synthesize(input: SpeechDriverSynthesizeInput): Promise<SpeechDriverOutput> {
			if (options.models.synthesizeSpeech === undefined) {
				throw new Error("Host PluginModelRegistry does not expose synthesizeSpeech");
			}
			const binding = input.profile?.providerBindings.openai;
			const explicitProviderId = input.providerId ?? binding?.providerId;
			const explicitModelId = input.modelId ?? binding?.modelId ?? input.backend.defaultModel;
			const voice = input.voice ?? binding?.voice ?? input.backend.defaultVoice;
			const instructions = buildEmotionInstructions(input.emotion, binding?.instructionsTemplate);
			const referenceAudios =
				binding?.dialect === "siliconflow" || input.backend.dialect === "siliconflow"
					? buildReferenceList(input)
					: voice === undefined
						? buildReferenceList(input)
						: undefined;

			const candidates: Array<{
				readonly modelId?: string | undefined;
				readonly providerId?: string | undefined;
			}> = [];
			if (explicitProviderId !== undefined || explicitModelId !== undefined) {
				candidates.push({
					...(explicitModelId === undefined ? {} : { modelId: explicitModelId }),
					...(explicitProviderId === undefined ? {} : { providerId: explicitProviderId }),
				});
			} else {
				const policy = options
					.routingPolicies()
					.find((entry) => entry.capability === MODEL_CAPABILITIES.audioTts);
				if (policy !== undefined) {
					candidates.push({
						modelId: policy.primary.modelId,
						providerId: policy.primary.providerId,
					});
					for (const fb of policy.fallbacks ?? []) {
						candidates.push({ modelId: fb.modelId, providerId: fb.providerId });
					}
				}
				candidates.push({});
			}

			let lastError: unknown;
			for (const candidate of candidates) {
				try {
					const result = await options.models.synthesizeSpeech({
						...(input.emotion === undefined ? {} : { emotion: input.emotion }),
						format: input.format,
						...(instructions === undefined ? {} : { instructions }),
						language: input.language,
						...(candidate.modelId === undefined ? {} : { modelId: candidate.modelId }),
						...(candidate.providerId === undefined ? {} : { providerId: candidate.providerId }),
						...(referenceAudios === undefined ? {} : { referenceAudios }),
						...(input.signal === undefined ? {} : { signal: input.signal }),
						speed: input.speed,
						text: input.text,
						...(voice === undefined ? {} : { voice }),
					});
					const durationMs =
						result.durationMs ?? estimateAudioDurationMs(result.audio, result.mimeType);
					return {
						audio: result.audio,
						...(durationMs === undefined ? {} : { durationMs }),
						mimeType: result.mimeType,
						modelId: result.modelId,
						providerId: result.providerId,
					};
				} catch (error) {
					lastError = error;
				}
			}
			if (lastError instanceof Error) throw lastError;
			throw new Error("No configured audio.tts model provider could synthesize speech");
		},
	};
}

export const openAiCompatibleSpeechDriver: SpeechBackendDriver = {
	kind: "openai-compatible",
	supportsInlineTags: false,
	async synthesize(input: SpeechDriverSynthesizeInput): Promise<SpeechDriverOutput> {
		const binding = input.profile?.providerBindings.openai;
		const rawBase = (input.backend.baseUrl ?? "https://api.openai.com/v1")
			.trim()
			.replace(/\/+$/u, "");
		const endpointPath = (input.backend.endpointPath ?? "/audio/speech").trim();
		const url = `${rawBase}${endpointPath.startsWith("/") ? endpointPath : `/${endpointPath}`}`;
		const apiKey = (input.backend.apiKey ?? input.config.openaiSpeechApiKey).trim();

		const dialect =
			binding?.dialect ??
			input.backend.dialect ??
			(rawBase.toLowerCase().includes("siliconflow") ? "siliconflow" : "standard");
		const modelId =
			input.modelId ??
			binding?.modelId ??
			input.backend.defaultModel ??
			(dialect === "siliconflow" ? "FunAudioLLM/CosyVoice2-0.5B" : "gpt-4o-mini-tts");

		const activeRef = input.emotionRef ?? input.primaryRef;
		const configuredVoice = input.voice ?? binding?.voice ?? input.backend.defaultVoice;
		const useSiliconFlowZeroShot =
			dialect === "siliconflow" &&
			activeRef !== undefined &&
			(configuredVoice === undefined || configuredVoice.trim().length === 0);

		const references = useSiliconFlowZeroShot
			? [
					{
						audio: `data:${activeRef.mimeType || "audio/wav"};base64,${Buffer.from(activeRef.bytes).toString("base64")}`,
						text: activeRef.clip.promptText,
					},
				]
			: undefined;

		const voice = useSiliconFlowZeroShot ? "" : configuredVoice?.trim() || "alloy";
		const instructions =
			dialect === "standard"
				? buildEmotionInstructions(input.emotion, binding?.instructionsTemplate)
				: undefined;

		const body: Record<string, unknown> = {
			input: input.text,
			model: modelId,
			response_format: input.format,
			speed: input.speed,
			voice,
			...(instructions === undefined ? {} : { instructions }),
			...(references === undefined ? {} : { references }),
		};

		const headers: Record<string, string> = {
			"content-type": "application/json",
			...(apiKey.length > 0 ? { authorization: `Bearer ${apiKey}` } : {}),
		};

		const { cleanup, signal } = withTimeoutSignal(input.backend.timeoutMs, input.signal);
		try {
			const response = await input.fetchImpl(url, {
				body: JSON.stringify(body),
				headers,
				method: "POST",
				signal,
			});
			if (!response.ok) {
				const detail = (await response.text().catch(() => "")).slice(0, 240);
				throw new Error(
					`OpenAI-compatible TTS (${input.backend.id}) failed with ${response.status}${detail ? `: ${detail}` : ""}`,
				);
			}
			const audio = new Uint8Array(await response.arrayBuffer());
			if (audio.byteLength === 0) {
				throw new Error(`OpenAI-compatible TTS (${input.backend.id}) returned empty audio`);
			}
			const headerMime = response.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase();
			const mimeType =
				headerMime && headerMime.startsWith("audio/")
					? headerMime
					: (MIME_BY_SPEECH_FORMAT[input.format] ?? "audio/mpeg");
			const durationMs = estimateAudioDurationMs(audio, mimeType);
			return {
				audio,
				...(durationMs === undefined ? {} : { durationMs }),
				mimeType,
				modelId,
				providerId: input.backend.id,
			};
		} finally {
			cleanup();
		}
	},
};
