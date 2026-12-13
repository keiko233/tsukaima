import { z } from "zod";

export const SPEECH_EMOTIONS = [
	"neutral",
	"happy",
	"angry",
	"sad",
	"afraid",
	"disgusted",
	"melancholic",
	"surprised",
	"calm",
	"whisper",
	"excited",
] as const;

export type SpeechEmotion = (typeof SPEECH_EMOTIONS)[number];

export const speechEmotionSchema = z.string().trim().min(1).max(40);

export const SPEECH_DRIVER_KINDS = [
	"model-registry",
	"openai-compatible",
	"indextts",
	"gpt-sovits",
	"fish-audio",
] as const;

export type SpeechDriverKind = (typeof SPEECH_DRIVER_KINDS)[number];
export const speechDriverKindSchema = z.enum(SPEECH_DRIVER_KINDS);

export const SPEECH_AUTO_REPLY_MODES = ["off", "mirror-audio", "always"] as const;
export type SpeechAutoReplyMode = (typeof SPEECH_AUTO_REPLY_MODES)[number];
export const speechAutoReplyModeSchema = z.enum(SPEECH_AUTO_REPLY_MODES);

export const PERSONA_AUTO_VOICE_MODES = ["inherit", "off", "mirror-audio", "always"] as const;
export type PersonaAutoVoiceMode = (typeof PERSONA_AUTO_VOICE_MODES)[number];
export const personaAutoVoiceModeSchema = z.enum(PERSONA_AUTO_VOICE_MODES);

export const SPEECH_LANGUAGES = ["auto", "zh", "en", "ja", "yue", "ko"] as const;
export type SpeechLanguage = (typeof SPEECH_LANGUAGES)[number];
export const speechLanguageSchema = z.enum(SPEECH_LANGUAGES);

export const SPEECH_OUTPUT_FORMATS = ["mp3", "wav", "opus", "ogg", "aac"] as const;
export type SpeechOutputFormat = (typeof SPEECH_OUTPUT_FORMATS)[number];
export const speechOutputFormatSchema = z.enum(SPEECH_OUTPUT_FORMATS);

/** Zero-shot reference audio clip backed by Tsukaima's content-addressed MediaService. */
export const voiceReferenceClipSchema = z
	.object({
		durationMs: z.number().int().positive().max(120_000).optional(),
		language: speechLanguageSchema.default("auto"),
		mediaId: z.string().trim().min(1).max(160),
		mimeType: z.string().trim().min(1).max(120).optional(),
		promptText: z.string().trim().max(1_000).default(""),
		sha256: z
			.string()
			.trim()
			.regex(/^[a-f0-9]{64}$/iu)
			.optional(),
	})
	.strict();
export type VoiceReferenceClip = z.infer<typeof voiceReferenceClipSchema>;

/** 8-dimensional emotion vector ordered [happy, angry, sad, afraid, disgusted, melancholic, surprised, calm]. */
export const indexTtsEmotionVectorSchema = z.tuple([
	z.number().min(0).max(1.5),
	z.number().min(0).max(1.5),
	z.number().min(0).max(1.5),
	z.number().min(0).max(1.5),
	z.number().min(0).max(1.5),
	z.number().min(0).max(1.5),
	z.number().min(0).max(1.5),
	z.number().min(0).max(1.5),
]);
export type IndexTtsEmotionVector = z.infer<typeof indexTtsEmotionVectorSchema>;

export const voiceProviderBindingsSchema = z
	.object({
		fishAudio: z
			.object({
				backendId: z.string().trim().min(1).max(120).optional(),
				latency: z.enum(["normal", "balanced"]).optional(),
				model: z.enum(["s3-pro", "s2-pro"]).optional(),
				referenceId: z.string().trim().min(1).max(200).optional(),
			})
			.strict()
			.optional(),
		gptSovits: z
			.object({
				backendId: z.string().trim().min(1).max(120).optional(),
				gptWeightsPath: z.string().trim().min(1).max(500).optional(),
				remoteRefPath: z.string().trim().min(1).max(500).optional(),
				sovitsWeightsPath: z.string().trim().min(1).max(500).optional(),
				speedFactor: z.number().min(0.25).max(3).optional(),
				textSplitMethod: z.string().trim().min(1).max(40).optional(),
			})
			.strict()
			.optional(),
		indextts: z
			.object({
				backendId: z.string().trim().min(1).max(120).optional(),
				defaultEmoVector: indexTtsEmotionVectorSchema.optional(),
				emoAlpha: z.number().min(0).max(1).optional(),
				useEmoText: z.boolean().optional(),
			})
			.strict()
			.optional(),
		openai: z
			.object({
				backendId: z.string().trim().min(1).max(120).optional(),
				dialect: z.enum(["standard", "siliconflow"]).optional(),
				instructionsTemplate: z.string().trim().max(500).optional(),
				modelId: z.string().trim().min(1).max(200).optional(),
				providerId: z.string().trim().min(1).max(120).optional(),
				voice: z.string().trim().max(200).optional(),
			})
			.strict()
			.optional(),
	})
	.strict();
export type VoiceProviderBindings = z.infer<typeof voiceProviderBindingsSchema>;

export const voiceProfileSchema = z
	.object({
		createdAt: z.string(),
		defaultSpeed: z.number().min(0.25).max(3).default(1),
		description: z.string().max(500).default(""),
		emotionRefs: z.record(z.string(), voiceReferenceClipSchema).default({}),
		id: z.string().trim().min(1).max(120),
		name: z.string().trim().min(1).max(120),
		preferredBackendId: z.string().trim().min(1).max(120).optional(),
		preferredDriver: speechDriverKindSchema.optional(),
		primaryRef: voiceReferenceClipSchema.optional(),
		providerBindings: voiceProviderBindingsSchema.default({}),
		tags: z.array(z.string().trim().min(1).max(40)).max(20).default([]),
		updatedAt: z.string(),
	})
	.strict();
export type VoiceProfile = z.infer<typeof voiceProfileSchema>;

export const voiceProfileUpsertInputSchema = z
	.object({
		defaultSpeed: z.number().min(0.25).max(3).optional(),
		description: z.string().max(500).optional(),
		emotionRefs: z.record(z.string(), voiceReferenceClipSchema).optional(),
		id: z.string().trim().min(1).max(120).optional(),
		name: z.string().trim().min(1).max(120),
		preferredBackendId: z.string().trim().min(1).max(120).nullable().optional(),
		preferredDriver: speechDriverKindSchema.nullable().optional(),
		primaryRef: voiceReferenceClipSchema.nullable().optional(),
		providerBindings: voiceProviderBindingsSchema.optional(),
		tags: z.array(z.string().trim().min(1).max(40)).max(20).optional(),
	})
	.strict();
export type VoiceProfileUpsertInput = z.infer<typeof voiceProfileUpsertInputSchema>;

/** Persona-level voice configuration persisted in `personas.behavior_json.voice`. */
export const personaVoiceBindingSchema = z
	.object({
		autoReplyMode: personaAutoVoiceModeSchema.optional(),
		defaultEmotion: speechEmotionSchema.optional(),
		speed: z.number().min(0.25).max(3).optional(),
		voiceProfileId: z.string().trim().min(1).max(120).nullable().optional(),
	})
	.strict();
export type PersonaVoiceBinding = z.infer<typeof personaVoiceBindingSchema>;

export const conversationVoiceBindingSchema = z
	.object({
		autoReplyMode: personaAutoVoiceModeSchema.optional(),
		conversationId: z.string().trim().min(1).max(200),
		updatedAt: z.string(),
		voiceProfileId: z.string().trim().min(1).max(120),
	})
	.strict();
export type ConversationVoiceBinding = z.infer<typeof conversationVoiceBindingSchema>;
