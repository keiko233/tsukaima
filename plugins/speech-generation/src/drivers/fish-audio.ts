import type { SpeechOutputFormat } from "@tsukaima/contracts";
import {
	estimateAudioDurationMs,
	MIME_BY_SPEECH_FORMAT,
	withTimeoutSignal,
	type SpeechBackendDriver,
	type SpeechDriverOutput,
	type SpeechDriverSynthesizeInput,
} from "./types.ts";

function resolveFishFormat(format: SpeechOutputFormat): "mp3" | "wav" | "opus" {
	if (format === "wav") return "wav";
	if (format === "opus" || format === "ogg") return "opus";
	return "mp3";
}

export const fishAudioSpeechDriver: SpeechBackendDriver = {
	kind: "fish-audio",
	supportsInlineTags: true,
	async synthesize(input: SpeechDriverSynthesizeInput): Promise<SpeechDriverOutput> {
		const rawBase = (input.backend.baseUrl ?? "https://api.fish.audio").trim().replace(/\/+$/u, "");
		const endpointPath = (input.backend.endpointPath ?? "/v1/tts").trim();
		const url = `${rawBase}${endpointPath.startsWith("/") ? endpointPath : `/${endpointPath}`}`;
		const apiKey = (input.backend.apiKey ?? input.config.fishAudioApiKey).trim();
		if (apiKey.length === 0) {
			throw new Error(`Fish Audio backend (${input.backend.id}) requires an API key`);
		}

		const binding = input.profile?.providerBindings.fishAudio;
		const modelHeader =
			(input.modelId as "s3-pro" | "s2-pro" | undefined) ??
			binding?.model ??
			input.backend.fishModel ??
			"s3-pro";
		const fishFormat = resolveFishFormat(input.format);

		const activeRef = input.emotionRef ?? input.primaryRef;
		let referenceId =
			input.voice?.trim() || binding?.referenceId?.trim() || input.backend.defaultVoice?.trim();
		if (
			(referenceId === undefined || referenceId.length === 0) &&
			activeRef?.sha256 !== undefined
		) {
			referenceId = await input.store.getCachedRemoteVoiceId(input.backend.id, activeRef.sha256);
		}

		const inlineReferences =
			(referenceId === undefined || referenceId.length === 0) && activeRef !== undefined
				? [
						{
							audio: Buffer.from(activeRef.bytes).toString("base64"),
							text: activeRef.clip.promptText,
						},
					]
				: undefined;

		const body: Record<string, unknown> = {
			format: fishFormat,
			latency: binding?.latency ?? "normal",
			...(fishFormat === "mp3" ? { mp3_bitrate: 192 } : {}),
			...(referenceId && referenceId.length > 0 ? { reference_id: referenceId } : {}),
			...(inlineReferences === undefined ? {} : { references: inlineReferences }),
			...(input.speed !== 1 ? { prosody: { speed: input.speed } } : {}),
			text: input.text,
		};

		const { cleanup, signal } = withTimeoutSignal(input.backend.timeoutMs, input.signal);
		try {
			const response = await input.fetchImpl(url, {
				body: JSON.stringify(body),
				headers: {
					authorization: `Bearer ${apiKey}`,
					"content-type": "application/json",
					model: modelHeader,
				},
				method: "POST",
				signal,
			});
			if (!response.ok) {
				const detail = (await response.text().catch(() => "")).slice(0, 240);
				throw new Error(
					`Fish Audio (${input.backend.id}) failed with ${response.status}${detail ? `: ${detail}` : ""}`,
				);
			}
			const audio = new Uint8Array(await response.arrayBuffer());
			if (audio.byteLength === 0) {
				throw new Error(`Fish Audio (${input.backend.id}) returned empty audio`);
			}
			const headerMime = response.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase();
			const mimeType =
				headerMime && headerMime.startsWith("audio/")
					? headerMime
					: (MIME_BY_SPEECH_FORMAT[fishFormat] ?? "audio/mpeg");
			const durationMs = estimateAudioDurationMs(audio, mimeType);
			return {
				audio,
				...(durationMs === undefined ? {} : { durationMs }),
				mimeType,
				modelId: modelHeader,
				providerId: input.backend.id,
			};
		} finally {
			cleanup();
		}
	},
};
