import type { SpeechLanguage, SpeechOutputFormat } from "@tsukaima/contracts";
import {
	AsyncMutex,
	estimateAudioDurationMs,
	MIME_BY_SPEECH_FORMAT,
	withTimeoutSignal,
	type ResolvedReferenceAudio,
	type SpeechBackendDriver,
	type SpeechDriverOutput,
	type SpeechDriverSynthesizeInput,
} from "./types.ts";

interface BackendWeightState {
	gptWeightsPath?: string | undefined;
	readonly mutex: AsyncMutex;
	sovitsWeightsPath?: string | undefined;
}

const weightStates = new Map<string, BackendWeightState>();

function stateForBackend(backendId: string): BackendWeightState {
	let state = weightStates.get(backendId);
	if (state === undefined) {
		state = { mutex: new AsyncMutex() };
		weightStates.set(backendId, state);
	}
	return state;
}

/** Reset weight cache in tests or on plugin teardown. */
export function clearGptSovitsWeightCache(): void {
	weightStates.clear();
}

/**
 * GPT-SoVITS `api_v2.py` rejects `prompt_lang: "auto"`, so infer a concrete language tag from
 * `promptText` whenever the clip language is set to `"auto"`.
 */
export function resolveGptSovitsPromptLang(lang: SpeechLanguage, promptText: string): string {
	if (lang !== "auto") return lang;
	if (/[\u3040-\u30ff]/u.test(promptText)) return "ja";
	if (/[\uac00-\ud7af]/u.test(promptText)) return "ko";
	if (/[\u4e00-\u9fff]/u.test(promptText)) return "zh";
	return "en";
}

function resolveGptSovitsMediaType(format: SpeechOutputFormat): "wav" | "ogg" | "aac" {
	if (format === "ogg" || format === "opus") return "ogg";
	if (format === "aac") return "aac";
	return "wav";
}

function resolveRefAudioPath(
	activeRef: ResolvedReferenceAudio,
	remoteRefPath: string | undefined,
	usingEmotionOverride: boolean,
	sharedRefMode: "ingress-url" | "local-stage" | "inline" | undefined,
): string {
	if (!usingEmotionOverride && remoteRefPath !== undefined && remoteRefPath.trim().length > 0) {
		return remoteRefPath.trim();
	}
	if (sharedRefMode === "local-stage" && activeRef.stagedPath !== undefined) {
		return activeRef.stagedPath;
	}
	if (activeRef.signedUrl !== undefined) {
		return activeRef.signedUrl;
	}
	if (activeRef.stagedPath !== undefined) {
		return activeRef.stagedPath;
	}
	throw new Error(
		"GPT-SoVITS requires a reference audio path: enable host ingress, local staging, or set providerBindings.gptSovits.remoteRefPath",
	);
}

export const gptSovitsSpeechDriver: SpeechBackendDriver = {
	kind: "gpt-sovits",
	supportsInlineTags: false,
	async synthesize(input: SpeechDriverSynthesizeInput): Promise<SpeechDriverOutput> {
		const usingEmotionOverride = input.emotionRef !== undefined;
		const activeRef = input.emotionRef ?? input.primaryRef;
		if (activeRef === undefined) {
			throw new Error(
				`GPT-SoVITS backend (${input.backend.id}) requires a VoiceProfile with a primaryRef or emotionRef clip`,
			);
		}
		const rawBase = (input.backend.baseUrl ?? "http://127.0.0.1:9880").trim().replace(/\/+$/u, "");
		const endpointPath = (input.backend.endpointPath ?? "/tts").trim();
		const ttsUrl = `${rawBase}${endpointPath.startsWith("/") ? endpointPath : `/${endpointPath}`}`;
		const binding = input.profile?.providerBindings.gptSovits;

		const refAudioPath = resolveRefAudioPath(
			activeRef,
			binding?.remoteRefPath,
			usingEmotionOverride,
			input.backend.sharedRefMode,
		);
		const mediaType = resolveGptSovitsMediaType(input.format);
		const promptText = activeRef.clip.promptText;
		const promptLang = resolveGptSovitsPromptLang(activeRef.clip.language, promptText);
		const textLang = input.language === "auto" ? "auto" : input.language;
		const speedFactor = binding?.speedFactor ?? input.speed;
		const modelId =
			input.modelId ?? binding?.sovitsWeightsPath ?? input.backend.defaultModel ?? "gpt-sovits-v2";

		const headers: Record<string, string> = {
			"content-type": "application/json",
			...(input.backend.apiKey && input.backend.apiKey.trim().length > 0
				? { authorization: `Bearer ${input.backend.apiKey.trim()}` }
				: {}),
		};

		const body = {
			batch_size: 1,
			media_type: mediaType,
			prompt_lang: promptLang,
			prompt_text: promptText,
			ref_audio_path: refAudioPath,
			repetition_penalty: 1.35,
			speed_factor: speedFactor,
			streaming_mode: false,
			temperature: 1,
			text: input.text,
			text_lang: textLang,
			text_split_method: binding?.textSplitMethod ?? "cut5",
			top_k: 5,
			top_p: 1,
		};

		const state = stateForBackend(input.backend.id);
		const runSynthesis = async (): Promise<SpeechDriverOutput> => {
			const { cleanup, signal } = withTimeoutSignal(input.backend.timeoutMs, input.signal);
			try {
				if (
					binding?.gptWeightsPath !== undefined &&
					binding.gptWeightsPath !== state.gptWeightsPath
				) {
					const weightRes = await input.fetchImpl(
						`${rawBase}/set_gpt_weights?weights_path=${encodeURIComponent(binding.gptWeightsPath)}`,
						{ headers, method: "GET", signal },
					);
					if (!weightRes.ok) {
						throw new Error(`GPT-SoVITS set_gpt_weights failed with ${weightRes.status}`);
					}
					state.gptWeightsPath = binding.gptWeightsPath;
				}
				if (
					binding?.sovitsWeightsPath !== undefined &&
					binding.sovitsWeightsPath !== state.sovitsWeightsPath
				) {
					const weightRes = await input.fetchImpl(
						`${rawBase}/set_sovits_weights?weights_path=${encodeURIComponent(binding.sovitsWeightsPath)}`,
						{ headers, method: "GET", signal },
					);
					if (!weightRes.ok) {
						throw new Error(`GPT-SoVITS set_sovits_weights failed with ${weightRes.status}`);
					}
					state.sovitsWeightsPath = binding.sovitsWeightsPath;
				}

				const response = await input.fetchImpl(ttsUrl, {
					body: JSON.stringify(body),
					headers,
					method: "POST",
					signal,
				});
				if (!response.ok) {
					const detail = (await response.text().catch(() => "")).slice(0, 240);
					throw new Error(
						`GPT-SoVITS (${input.backend.id}) failed with ${response.status}${detail ? `: ${detail}` : ""}`,
					);
				}
				const audio = new Uint8Array(await response.arrayBuffer());
				if (audio.byteLength === 0) {
					throw new Error(`GPT-SoVITS (${input.backend.id}) returned empty audio`);
				}
				const headerMime = response.headers
					.get("content-type")
					?.split(";")[0]
					?.trim()
					.toLowerCase();
				const mimeType =
					headerMime && headerMime.startsWith("audio/")
						? headerMime
						: (MIME_BY_SPEECH_FORMAT[mediaType] ?? "audio/wav");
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
		};

		if (binding?.gptWeightsPath !== undefined || binding?.sovitsWeightsPath !== undefined) {
			return await state.mutex.runExclusive(runSynthesis);
		}
		return await runSynthesis();
	},
};
