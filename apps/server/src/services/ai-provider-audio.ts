import type { AiProviderKind, AiProviderModel } from "@tsukaima/contracts";
import {
	MODEL_CAPABILITIES,
	type PluginAudioTranscribeRequest,
	type PluginAudioTranscribeResult,
	type PluginSpeechSynthesizeRequest,
	type PluginSpeechSynthesizeResult,
} from "@tsukaima/sdk";

export type AudioFetch = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

const EXTENSION_BY_MIME: Readonly<Record<string, { readonly ext: string; readonly mime: string }>> =
	{
		"audio/aac": { ext: "aac", mime: "audio/aac" },
		"audio/amr": { ext: "amr", mime: "audio/amr" },
		"audio/flac": { ext: "flac", mime: "audio/flac" },
		"audio/m4a": { ext: "m4a", mime: "audio/mp4" },
		"audio/mp3": { ext: "mp3", mime: "audio/mpeg" },
		"audio/mp4": { ext: "m4a", mime: "audio/mp4" },
		"audio/mpeg": { ext: "mp3", mime: "audio/mpeg" },
		"audio/ogg": { ext: "ogg", mime: "audio/ogg" },
		"audio/opus": { ext: "opus", mime: "audio/opus" },
		"audio/wav": { ext: "wav", mime: "audio/wav" },
		"audio/wave": { ext: "wav", mime: "audio/wav" },
		"audio/webm": { ext: "webm", mime: "audio/webm" },
		"audio/x-flac": { ext: "flac", mime: "audio/flac" },
		"audio/x-m4a": { ext: "m4a", mime: "audio/mp4" },
		"audio/x-wav": { ext: "wav", mime: "audio/wav" },
	};

const MIME_BY_FORMAT: Readonly<Record<string, string>> = {
	aac: "audio/aac",
	mp3: "audio/mpeg",
	ogg: "audio/ogg",
	opus: "audio/opus",
	wav: "audio/wav",
};

function detectMagicAudioContainer(
	bytes: Uint8Array,
): { readonly ext: string; readonly mime: string } | undefined {
	if (bytes.byteLength >= 12) {
		if (
			bytes[0] === 0x52 &&
			bytes[1] === 0x49 &&
			bytes[2] === 0x46 &&
			bytes[3] === 0x46 &&
			bytes[8] === 0x57 &&
			bytes[9] === 0x41 &&
			bytes[10] === 0x56 &&
			bytes[11] === 0x45
		) {
			return { ext: "wav", mime: "audio/wav" };
		}
		if (bytes[4] === 0x66 && bytes[5] === 0x74 && bytes[6] === 0x79 && bytes[7] === 0x70) {
			return { ext: "m4a", mime: "audio/mp4" };
		}
	}
	if (
		bytes.byteLength >= 5 &&
		bytes[0] === 0x23 &&
		bytes[1] === 0x21 &&
		bytes[2] === 0x41 &&
		bytes[3] === 0x4d &&
		bytes[4] === 0x52
	) {
		return { ext: "amr", mime: "audio/amr" };
	}
	if (bytes.byteLength >= 4) {
		if (bytes[0] === 0x4f && bytes[1] === 0x67 && bytes[2] === 0x67 && bytes[3] === 0x53) {
			return { ext: "ogg", mime: "audio/ogg" };
		}
		if (bytes[0] === 0x66 && bytes[1] === 0x4c && bytes[2] === 0x61 && bytes[3] === 0x43) {
			return { ext: "flac", mime: "audio/flac" };
		}
		if (bytes[0] === 0x1a && bytes[1] === 0x45 && bytes[2] === 0xdf && bytes[3] === 0xa3) {
			return { ext: "webm", mime: "audio/webm" };
		}
	}
	if (bytes.byteLength >= 3) {
		if (bytes[0] === 0x49 && bytes[1] === 0x44 && bytes[2] === 0x33) {
			return { ext: "mp3", mime: "audio/mpeg" };
		}
	}
	if (bytes.byteLength >= 2 && bytes[0] === 0xff && (bytes[1]! & 0xe0) === 0xe0) {
		return { ext: "mp3", mime: "audio/mpeg" };
	}
	return undefined;
}

/**
 * Derive a concrete multipart filename (`audio.<ext>`) and normalized MIME type so strict
 * OpenAI-compatible STT servers (Whisper, Groq, SiliconFlow, faster-whisper-server) can infer
 * container format reliably.
 */
export function audioFileNameForMimeType(
	mimeType: string | undefined,
	bytes: Uint8Array,
): { readonly fileName: string; readonly mimeType: string } {
	const normalized = mimeType?.split(";")[0]?.trim().toLowerCase();
	if (normalized !== undefined && normalized in EXTENSION_BY_MIME) {
		const hit = EXTENSION_BY_MIME[normalized]!;
		return { fileName: `audio.${hit.ext}`, mimeType: hit.mime };
	}
	const magic = detectMagicAudioContainer(bytes);
	if (magic !== undefined) {
		return { fileName: `audio.${magic.ext}`, mimeType: magic.mime };
	}
	return {
		fileName: "audio.mp3",
		mimeType:
			normalized && normalized.length > 0 && !normalized.includes("*") ? normalized : "audio/mpeg",
	};
}

function selectTranscribeModel(
	enabledModels: readonly AiProviderModel[],
	requestedModelId: string | undefined,
	capabilitiesOf: (model: AiProviderModel) => readonly string[],
	kind: AiProviderKind,
): AiProviderModel | undefined {
	if (requestedModelId !== undefined) {
		const exact = enabledModels.find((candidate) => candidate.id === requestedModelId);
		if (exact !== undefined) return exact;
	}
	const dedicated = enabledModels.find((candidate) =>
		capabilitiesOf(candidate).includes(MODEL_CAPABILITIES.audioTranscribe),
	);
	if (dedicated !== undefined) return dedicated;
	if (kind === "gemini") {
		return enabledModels.find((candidate) =>
			capabilitiesOf(candidate).includes(MODEL_CAPABILITIES.audioInput),
		);
	}
	return undefined;
}

async function transcribeGeminiAudio(input: {
	readonly apiKey: string;
	readonly baseUrl: string;
	readonly fetchImpl: AudioFetch;
	readonly headers: Readonly<Record<string, string>>;
	readonly mimeType: string;
	readonly modelId: string;
	readonly providerId: string;
	readonly rawBytes: Uint8Array;
}): Promise<PluginAudioTranscribeResult> {
	const endpointBase =
		input.baseUrl.endsWith("/v1beta") || input.baseUrl.endsWith("/v1")
			? input.baseUrl
			: `${input.baseUrl}/v1beta`;
	const url = `${endpointBase}/models/${encodeURIComponent(input.modelId)}:generateContent`;
	const response = await input.fetchImpl(url, {
		body: JSON.stringify({
			contents: [
				{
					parts: [
						{
							text: "Transcribe the spoken audio verbatim. Output only the transcript text without commentary.",
						},
						{
							inlineData: {
								data: Buffer.from(input.rawBytes).toString("base64"),
								mimeType: input.mimeType,
							},
						},
					],
					role: "user",
				},
			],
		}),
		headers: {
			...input.headers,
			"content-type": "application/json",
			"x-goog-api-key": input.apiKey,
		},
		method: "POST",
	});
	if (!response.ok) {
		throw new Error(`Audio transcription failed with ${response.status}`);
	}
	const payload = (await response.json()) as {
		readonly candidates?: readonly {
			readonly content?: {
				readonly parts?: readonly { readonly text?: string }[];
			};
		}[];
	};
	const text = (payload.candidates?.[0]?.content?.parts ?? [])
		.map((part) => part.text ?? "")
		.join("")
		.trim();
	return {
		modelId: input.modelId,
		providerId: input.providerId,
		text,
	};
}

export async function transcribeOpenAiAudio(input: {
	readonly apiKey: string;
	readonly baseUrl: string;
	readonly capabilitiesOf: (model: AiProviderModel) => readonly string[];
	readonly configured: boolean;
	readonly enabledModels: readonly AiProviderModel[];
	readonly fetchImpl: AudioFetch;
	readonly headers: Readonly<Record<string, string>>;
	readonly kind: AiProviderKind;
	readonly providerId: string;
	readonly request: PluginAudioTranscribeRequest;
}): Promise<PluginAudioTranscribeResult> {
	if (!input.configured) throw new Error(`AI provider ${input.providerId} is not configured`);
	if (input.kind !== "openai" && input.kind !== "openai-compatible" && input.kind !== "gemini") {
		throw new Error(`Audio transcription is not supported by ${input.kind} provider`);
	}
	const model = selectTranscribeModel(
		input.enabledModels,
		input.request.modelId,
		input.capabilitiesOf,
		input.kind,
	);
	if (model === undefined) {
		throw new Error("No enabled audio-transcribe model is configured");
	}
	const rawBytes =
		typeof input.request.audio === "string"
			? new TextEncoder().encode(input.request.audio)
			: input.request.audio instanceof ArrayBuffer
				? new Uint8Array(input.request.audio)
				: input.request.audio;
	const { fileName, mimeType } = audioFileNameForMimeType(input.request.mimeType, rawBytes);
	if (input.kind === "gemini") {
		return await transcribeGeminiAudio({
			apiKey: input.apiKey,
			baseUrl: input.baseUrl,
			fetchImpl: input.fetchImpl,
			headers: input.headers,
			mimeType,
			modelId: model.id,
			providerId: input.providerId,
			rawBytes,
		});
	}
	const copy = new Uint8Array(rawBytes.byteLength);
	copy.set(rawBytes);
	const form = new FormData();
	form.set("model", model.id);
	form.set("file", new Blob([copy], { type: mimeType }), fileName);
	const response = await input.fetchImpl(`${input.baseUrl}/audio/transcriptions`, {
		body: form,
		headers: { ...input.headers, authorization: `Bearer ${input.apiKey}` },
		method: "POST",
	});
	if (!response.ok) {
		throw new Error(`Audio transcription failed with ${response.status}`);
	}
	const payload = (await response.json()) as {
		readonly language?: string;
		readonly text?: string;
	};
	return {
		...(payload.language === undefined ? {} : { language: payload.language }),
		modelId: model.id,
		providerId: input.providerId,
		text: payload.text ?? "",
	};
}

export async function synthesizeOpenAiSpeech(input: {
	readonly apiKey: string;
	readonly baseUrl: string;
	readonly capabilitiesOf: (model: AiProviderModel) => readonly string[];
	readonly configured: boolean;
	readonly enabledModels: readonly AiProviderModel[];
	readonly fetchImpl: AudioFetch;
	readonly headers: Readonly<Record<string, string>>;
	readonly kind: AiProviderKind;
	readonly providerId: string;
	readonly request: PluginSpeechSynthesizeRequest;
}): Promise<PluginSpeechSynthesizeResult> {
	if (!input.configured) throw new Error(`AI provider ${input.providerId} is not configured`);
	if (input.kind !== "openai" && input.kind !== "openai-compatible") {
		throw new Error(`Speech synthesis is not supported by ${input.kind} provider`);
	}
	const model =
		(input.request.modelId === undefined
			? undefined
			: input.enabledModels.find(
					(candidate) =>
						candidate.id === input.request.modelId &&
						input.capabilitiesOf(candidate).includes(MODEL_CAPABILITIES.audioTts),
				)) ??
		input.enabledModels.find((candidate) =>
			input.capabilitiesOf(candidate).includes(MODEL_CAPABILITIES.audioTts),
		);
	if (model === undefined) {
		throw new Error("No enabled speech-synthesis model is configured");
	}
	const format = input.request.format ?? "mp3";
	const hasRefs =
		input.request.referenceAudios !== undefined && input.request.referenceAudios.length > 0;
	const references = hasRefs
		? input.request.referenceAudios!.map((ref) => ({
				audio: `data:${ref.mimeType || "audio/wav"};base64,${Buffer.from(ref.audio).toString("base64")}`,
				text: ref.promptText ?? "",
			}))
		: undefined;
	const voice = hasRefs ? (input.request.voice ?? "") : input.request.voice?.trim() || "alloy";
	const body: Record<string, unknown> = {
		input: input.request.text,
		model: model.id,
		response_format: format,
		voice,
		...(input.request.speed === undefined ? {} : { speed: input.request.speed }),
		...(input.request.instructions === undefined || input.request.instructions.trim().length === 0
			? {}
			: { instructions: input.request.instructions.trim() }),
		...(references === undefined ? {} : { references }),
	};
	const response = await input.fetchImpl(`${input.baseUrl}/audio/speech`, {
		body: JSON.stringify(body),
		headers: {
			...input.headers,
			authorization: `Bearer ${input.apiKey}`,
			"content-type": "application/json",
		},
		method: "POST",
		...(input.request.signal === undefined ? {} : { signal: input.request.signal }),
	});
	if (!response.ok) {
		throw new Error(`Speech synthesis failed with ${response.status}`);
	}
	const bytes = new Uint8Array(await response.arrayBuffer());
	if (bytes.byteLength === 0) {
		throw new Error("Speech synthesis returned empty audio payload");
	}
	const headerMime = response.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase();
	const mimeType =
		headerMime && headerMime.startsWith("audio/")
			? headerMime
			: (MIME_BY_FORMAT[format] ?? "audio/mpeg");
	return {
		audio: bytes,
		mimeType,
		modelId: model.id,
		providerId: input.providerId,
	};
}
