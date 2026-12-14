import type { IndexTtsEmotionVector } from "@tsukaima/contracts";
import {
	estimateAudioDurationMs,
	MIME_BY_SPEECH_FORMAT,
	withTimeoutSignal,
	type ResolvedReferenceAudio,
	type SpeechBackendDriver,
	type SpeechDriverOutput,
	type SpeechDriverSynthesizeInput,
} from "./types.ts";

/**
 * IndexTTS-2 / 2.5 8-dimensional emotion vector order:
 * [happy, angry, sad, afraid, disgusted, melancholic, surprised, calm]
 */
const PRESET_EMO_VECTORS: Readonly<Record<string, IndexTtsEmotionVector>> = {
	afraid: [0, 0, 0, 0.85, 0, 0, 0.15, 0],
	angry: [0, 0.85, 0, 0, 0.1, 0, 0, 0],
	calm: [0, 0, 0, 0, 0, 0, 0, 0.9],
	disgusted: [0, 0.1, 0, 0, 0.85, 0, 0, 0],
	excited: [0.85, 0, 0, 0, 0, 0, 0.35, 0],
	happy: [0.85, 0, 0, 0, 0, 0, 0, 0.1],
	melancholic: [0, 0, 0.25, 0, 0, 0.8, 0, 0],
	neutral: [0, 0, 0, 0, 0, 0, 0, 0.6],
	sad: [0, 0, 0.85, 0, 0, 0.2, 0, 0],
	surprised: [0.1, 0, 0, 0, 0, 0, 0.85, 0],
	whisper: [0, 0, 0, 0, 0, 0.15, 0, 0.85],
};

function encodeRefPrompt(
	ref: ResolvedReferenceAudio,
	sharedRefMode: "ingress-url" | "local-stage" | "inline" | undefined,
): { readonly base64: string; readonly prompt: string } {
	const base64 = Buffer.from(ref.bytes).toString("base64");
	if (sharedRefMode === "local-stage" && ref.stagedPath !== undefined) {
		return { base64, prompt: ref.stagedPath };
	}
	if (sharedRefMode === "ingress-url" && ref.signedUrl !== undefined) {
		return { base64, prompt: ref.signedUrl };
	}
	return {
		base64,
		prompt:
			ref.signedUrl ?? ref.stagedPath ?? `data:${ref.mimeType || "audio/wav"};base64,${base64}`,
	};
}

function isQwenEmoDisabledError(status: number, bodyText: string): boolean {
	if (status < 400) return false;
	return /use_qwen_emo|qwen_emo|emo_text/iu.test(bodyText);
}

async function decodeIndexTtsResponse(
	response: Response,
	fallbackFormat: SpeechDriverSynthesizeInput["format"],
): Promise<{ readonly audio: Uint8Array; readonly mimeType: string }> {
	const headerMime =
		response.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() ?? "";
	if (headerMime.includes("application/json")) {
		const json = (await response.json()) as {
			readonly audio?: string;
			readonly audio_base64?: string;
			readonly b64_json?: string;
			readonly mime_type?: string;
		};
		const b64 = json.audio_base64 ?? json.b64_json ?? json.audio;
		if (typeof b64 !== "string" || b64.trim().length === 0) {
			throw new Error("IndexTTS JSON response contained no audio payload");
		}
		const clean = b64.includes(",") ? b64.slice(b64.indexOf(",") + 1) : b64;
		const audio = new Uint8Array(Buffer.from(clean, "base64"));
		return {
			audio,
			mimeType: json.mime_type ?? MIME_BY_SPEECH_FORMAT[fallbackFormat] ?? "audio/wav",
		};
	}
	const audio = new Uint8Array(await response.arrayBuffer());
	return {
		audio,
		mimeType: headerMime.startsWith("audio/")
			? headerMime
			: (MIME_BY_SPEECH_FORMAT[fallbackFormat] ?? "audio/wav"),
	};
}

export const indexTtsSpeechDriver: SpeechBackendDriver = {
	kind: "indextts",
	supportsInlineTags: false,
	async synthesize(input: SpeechDriverSynthesizeInput): Promise<SpeechDriverOutput> {
		if (input.primaryRef === undefined) {
			throw new Error(
				`IndexTTS backend (${input.backend.id}) requires a VoiceProfile with a primaryRef reference clip`,
			);
		}
		const rawBase = (input.backend.baseUrl ?? "http://127.0.0.1:8000").trim().replace(/\/+$/u, "");
		const endpointPath = (input.backend.endpointPath ?? "/tts").trim();
		const url = `${rawBase}${endpointPath.startsWith("/") ? endpointPath : `/${endpointPath}`}`;
		const binding = input.profile?.providerBindings.indextts;
		const modelId = input.modelId ?? input.backend.defaultModel ?? "indextts-2";

		const spk = encodeRefPrompt(input.primaryRef, input.backend.sharedRefMode);
		const clampedSpeed = Math.max(0.25, Math.min(3, input.speed));
		const durationFactor = Number((1 / clampedSpeed).toFixed(3));
		const emoAlpha = binding?.emoAlpha ?? 0.75;

		const basePayload: Record<string, unknown> = {
			duration_factor: durationFactor,
			format: input.format,
			model: modelId,
			spk_audio_base64: spk.base64,
			spk_audio_prompt: spk.prompt,
			text: input.text,
			use_random: false,
		};

		const vectorForEmotion: IndexTtsEmotionVector | undefined =
			(input.emotion !== undefined ? PRESET_EMO_VECTORS[input.emotion] : undefined) ??
			binding?.defaultEmoVector;

		let primaryPayload: Record<string, unknown>;
		let fallbackVectorPayload: Record<string, unknown> | undefined;

		if (input.emotionRef !== undefined) {
			const emo = encodeRefPrompt(input.emotionRef, input.backend.sharedRefMode);
			primaryPayload = {
				...basePayload,
				emo_alpha: emoAlpha,
				emo_audio_base64: emo.base64,
				emo_audio_prompt: emo.prompt,
			};
		} else if (
			binding?.useEmoText === true &&
			input.emotion !== undefined &&
			input.emotion !== "neutral"
		) {
			primaryPayload = {
				...basePayload,
				emo_alpha: binding.emoAlpha ?? 0.6,
				emo_text: input.emotion,
				use_emo_text: true,
			};
			fallbackVectorPayload =
				vectorForEmotion === undefined
					? { ...basePayload, use_emo_text: false }
					: {
							...basePayload,
							emo_alpha: emoAlpha,
							emo_vector: [...vectorForEmotion],
							use_emo_text: false,
						};
		} else if (vectorForEmotion !== undefined) {
			primaryPayload = {
				...basePayload,
				emo_alpha: emoAlpha,
				emo_vector: [...vectorForEmotion],
			};
		} else {
			primaryPayload = basePayload;
		}

		const headers: Record<string, string> = {
			"content-type": "application/json",
			...(input.backend.apiKey && input.backend.apiKey.trim().length > 0
				? { authorization: `Bearer ${input.backend.apiKey.trim()}` }
				: {}),
		};

		const { cleanup, signal } = withTimeoutSignal(input.backend.timeoutMs, input.signal);
		try {
			let response = await input.fetchImpl(url, {
				body: JSON.stringify(primaryPayload),
				headers,
				method: "POST",
				signal,
			});
			if (!response.ok && fallbackVectorPayload !== undefined) {
				const errBody = await response.text().catch(() => "");
				if (isQwenEmoDisabledError(response.status, errBody)) {
					response = await input.fetchImpl(url, {
						body: JSON.stringify(fallbackVectorPayload),
						headers,
						method: "POST",
						signal,
					});
				} else {
					throw new Error(
						`IndexTTS (${input.backend.id}) failed with ${response.status}${errBody ? `: ${errBody.slice(0, 240)}` : ""}`,
					);
				}
			}
			if (!response.ok) {
				const errBody = (await response.text().catch(() => "")).slice(0, 240);
				throw new Error(
					`IndexTTS (${input.backend.id}) failed with ${response.status}${errBody ? `: ${errBody}` : ""}`,
				);
			}
			const decoded = await decodeIndexTtsResponse(response, input.format);
			if (decoded.audio.byteLength === 0) {
				throw new Error(`IndexTTS (${input.backend.id}) returned empty audio`);
			}
			const durationMs = estimateAudioDurationMs(decoded.audio, decoded.mimeType);
			return {
				audio: decoded.audio,
				...(durationMs === undefined ? {} : { durationMs }),
				mimeType: decoded.mimeType,
				modelId,
				providerId: input.backend.id,
			};
		} finally {
			cleanup();
		}
	},
};
