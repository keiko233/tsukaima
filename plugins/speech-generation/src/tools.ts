import {
	SPEECH_LANGUAGES,
	SPEECH_OUTPUT_FORMATS,
	speechLanguageSchema,
	speechOutputFormatSchema,
	type MessagePart,
} from "@tsukaima/contracts";
import type { PluginContext, ToolResult } from "@tsukaima/sdk";
import type { SpeechGenerationConfig } from "./config.ts";
import { GENERATE_SPEECH_MODEL_NAME, GENERATE_SPEECH_TOOL } from "./manifest.ts";
import type { SpeechSynthesizerService } from "./service.ts";

function optionalString(value: unknown): string | undefined {
	if (typeof value !== "string") return undefined;
	const trimmed = value.trim();
	return trimmed.length > 0 ? trimmed : undefined;
}

function optionalNumber(value: unknown): number | undefined {
	return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

function jsonToolResult(payload: Record<string, unknown>, isError = false): ToolResult {
	return {
		content: [{ text: JSON.stringify(payload), type: "text" }],
		...(isError ? { isError: true } : {}),
	};
}

export function registerSpeechTools(options: {
	readonly context: PluginContext;
	readonly getConfig: () => SpeechGenerationConfig;
	readonly onToolDeliveredVoice?: ((conversationId: string) => void) | undefined;
	readonly synthesizer: SpeechSynthesizerService;
}): void {
	const { context, getConfig, synthesizer } = options;
	context.tools.register({
		description:
			"Synthesize natural or character-voiced speech audio (TTS) using the active Persona's VoiceProfile or a specified TTS backend (OpenAI/SiliconFlow, IndexTTS-2/2.5, GPT-SoVITS, or Fish Audio). When deliver is true (default in chat), sends the voice message directly to the current conversation; otherwise returns a canonical tsukaima://media/<mediaId> reference.",
		execute: async (rawInput, invocationContext) => {
			const config = getConfig();
			if (!config.enabled) {
				return jsonToolResult(
					{ error: "speech-generation plugin is currently disabled", ok: false },
					true,
				);
			}
			const text = optionalString(rawInput.text);
			if (text === undefined) {
				return jsonToolResult({ error: "text is required for generate_speech", ok: false }, true);
			}

			const langParsed =
				rawInput.language === undefined
					? undefined
					: speechLanguageSchema.safeParse(rawInput.language);
			const formatParsed =
				rawInput.format === undefined
					? undefined
					: speechOutputFormatSchema.safeParse(rawInput.format);

			try {
				const outcome = await synthesizer.synthesize({
					...(optionalString(rawInput.backendId) === undefined
						? {}
						: { backendId: optionalString(rawInput.backendId)! }),
					...(invocationContext.conversationId === undefined
						? {}
						: { conversationId: invocationContext.conversationId }),
					...(optionalString(rawInput.emotion) === undefined
						? {}
						: { emotion: optionalString(rawInput.emotion)! }),
					...(formatParsed?.success ? { format: formatParsed.data } : {}),
					isAutoReply: false,
					...(langParsed?.success ? { language: langParsed.data } : {}),
					...(optionalString(rawInput.modelId) === undefined
						? {}
						: { modelId: optionalString(rawInput.modelId)! }),
					...(optionalString(rawInput.providerId) === undefined
						? {}
						: { providerId: optionalString(rawInput.providerId)! }),
					...(invocationContext.signal === undefined ? {} : { signal: invocationContext.signal }),
					...(optionalNumber(rawInput.speed) === undefined
						? {}
						: { speed: optionalNumber(rawInput.speed)! }),
					text,
					...(optionalString(rawInput.voice) === undefined
						? {}
						: { voice: optionalString(rawInput.voice)! }),
					...(optionalString(rawInput.voiceProfileId) === undefined
						? {}
						: { voiceProfileId: optionalString(rawInput.voiceProfileId)! }),
				});

				if (outcome.skipped) {
					return jsonToolResult(
						{
							error: `Speech script skipped (${outcome.reason})`,
							ok: false,
							reason: outcome.reason,
						},
						true,
					);
				}

				const shouldDeliver =
					rawInput.deliver !== false &&
					invocationContext.conversationId !== undefined &&
					context.outbound !== undefined;

				let delivered = false;
				let deliveryError: string | undefined;
				if (shouldDeliver) {
					const conversationId = invocationContext.conversationId!;
					const audioPart: MessagePart = {
						...(outcome.durationMs === undefined ? {} : { durationMs: outcome.durationMs }),
						mediaId: outcome.media.id,
						mimeType: outcome.mimeType,
						sha256: outcome.media.sha256,
						transcript: outcome.sanitizedText,
						transcriptStatus: "ok",
						type: "audio",
					};
					options.onToolDeliveredVoice?.(conversationId);
					try {
						await context.outbound!.sendToConversation({
							conversationId,
							parts: [audioPart],
						});
						delivered = true;
					} catch (error) {
						deliveryError = error instanceof Error ? error.message : String(error);
					}
				}

				return jsonToolResult({
					backendId: outcome.backendId,
					delivered,
					...(deliveryError === undefined ? {} : { deliveryError }),
					...(outcome.durationMs === undefined ? {} : { durationMs: outcome.durationMs }),
					...(outcome.emotion === undefined ? {} : { emotion: outcome.emotion }),
					mediaId: outcome.media.id,
					mediaUri: `tsukaima://media/${outcome.media.id}`,
					mimeType: outcome.mimeType,
					modelId: outcome.modelId,
					ok: true,
					...(outcome.personaId === undefined ? {} : { personaId: outcome.personaId }),
					...(outcome.profileId === undefined ? {} : { profileId: outcome.profileId }),
					providerId: outcome.providerId,
					sanitizedText: outcome.sanitizedText,
					source: outcome.source,
				});
			} catch (error) {
				return jsonToolResult(
					{
						error: error instanceof Error ? error.message : String(error),
						ok: false,
					},
					true,
				);
			}
		},
		modelName: GENERATE_SPEECH_MODEL_NAME,
		name: GENERATE_SPEECH_TOOL,
		parameters: {
			additionalProperties: false,
			properties: {
				backendId: {
					description:
						"Optional TTS backend ID (e.g. 'host-models', 'indextts-local', 'gptsovits-local', 'fish-cloud').",
					type: "string",
				},
				deliver: {
					description:
						"Deliver the synthesized voice message directly to the current conversation (default: true). Set false to only store and return tsukaima://media/<mediaId>.",
					type: "boolean",
				},
				emotion: {
					description:
						"Optional emotion cue (e.g. 'happy', 'sad', 'angry', 'calm', 'whisper', 'excited', 'surprised', 'melancholic').",
					type: "string",
				},
				format: {
					description: "Optional output audio format.",
					enum: [...SPEECH_OUTPUT_FORMATS],
					type: "string",
				},
				language: {
					description: "Optional spoken language hint.",
					enum: [...SPEECH_LANGUAGES],
					type: "string",
				},
				modelId: {
					description: "Optional upstream TTS model identifier.",
					type: "string",
				},
				providerId: {
					description: "Optional host AI provider ID when routing via host-models.",
					type: "string",
				},
				speed: {
					description: "Optional speaking rate multiplier (0.25 to 3.0; 1.0 = normal).",
					maximum: 3,
					minimum: 0.25,
					type: "number",
				},
				text: {
					description:
						"Spoken dialogue to synthesize. Write natural spoken sentences without code blocks or URLs.",
					type: "string",
				},
				voice: {
					description: "Optional provider preset voice name or reference_id override.",
					type: "string",
				},
				voiceProfileId: {
					description:
						"Optional VoiceProfile ID override. Omit to automatically use the active Persona or conversation voice profile.",
					type: "string",
				},
			},
			required: ["text"],
			type: "object",
		},
		policy: {
			lazy: true,
			maxConcurrent: 2,
			surface: "chat",
			timeoutMs: 120_000,
			visibility: "model",
		},
		requiredPermissions: ["tools", "media.write"],
		surface: "chat",
	});
}
