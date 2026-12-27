"use client";

import {
	SPEECH_EMOTIONS,
	SPEECH_LANGUAGES,
	type SpeechEmotion,
	type SpeechLanguage,
	type VoiceReferenceClip,
} from "@tsukaima/contracts";
import {
	Button,
	Field,
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
	Input,
	usePluginI18n,
	usePluginRpc,
	usePluginToast,
} from "@tsukaima/sdk/ui";
import { Mic, Play, Scissors, Square, Upload } from "lucide-react";
import { useEffect, useMemo, useRef, useState, type ChangeEvent } from "react";
import {
	computeWaveformPeaks,
	encodeAudioChannelsToWav,
	parseWavBytes,
	sliceChannelSamples,
	type WavDecodedAudio,
} from "./audio-wav-trim.ts";
import { SPEECH_REFS_UPLOAD_RPC } from "./manifest.ts";

export type ClipSlotTarget = "primary" | SpeechEmotion;

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function uint8ToDataUrlWav(bytes: Uint8Array): string {
	let binary = "";
	const chunk = 0x8000;
	for (let i = 0; i < bytes.length; i += chunk) {
		binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
	}
	return `data:audio/wav;base64,${btoa(binary)}`;
}

async function decodeBrowserAudioBytes(bytes: Uint8Array): Promise<WavDecodedAudio> {
	const AudioCtx =
		globalThis.AudioContext ??
		(globalThis as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
	if (AudioCtx !== undefined) {
		const ctx = new AudioCtx();
		try {
			const copy = bytes.buffer.slice(
				bytes.byteOffset,
				bytes.byteOffset + bytes.byteLength,
			) as ArrayBuffer;
			const decoded = await ctx.decodeAudioData(copy);
			const channels: Float32Array[] = [];
			for (let ch = 0; ch < Math.min(2, decoded.numberOfChannels); ch += 1) {
				channels.push(new Float32Array(decoded.getChannelData(ch)));
			}
			return {
				channels,
				durationSec: decoded.duration,
				sampleRate: decoded.sampleRate,
			};
		} finally {
			void ctx.close().catch(() => {});
		}
	}
	const parsed = parseWavBytes(bytes);
	if (parsed !== undefined) return parsed;
	throw new Error("WebAudio decoder is unavailable for this audio format");
}

export function SpeechClipTrimmer(props: {
	readonly defaultLanguage: SpeechLanguage;
	readonly defaultPromptText: string;
	readonly onClipUploaded: (slot: ClipSlotTarget, clip: VoiceReferenceClip) => void;
}) {
	const t = usePluginI18n();
	const rpc = usePluginRpc();
	const toast = usePluginToast();

	const [decoded, setDecoded] = useState<WavDecodedAudio | null>(null);
	const [sourceName, setSourceName] = useState("");
	const [slot, setSlot] = useState<ClipSlotTarget>("primary");
	const [startSec, setStartSec] = useState(0);
	const [endSec, setEndSec] = useState(8);
	const [promptText, setPromptText] = useState(props.defaultPromptText);
	const [language, setLanguage] = useState<SpeechLanguage>(props.defaultLanguage);
	const [recording, setRecording] = useState(false);
	const [uploading, setUploading] = useState(false);
	const [previewUrl, setPreviewUrl] = useState<string | null>(null);
	const recorderRef = useRef<MediaRecorder | null>(null);

	useEffect(() => {
		setPromptText(props.defaultPromptText);
	}, [props.defaultPromptText]);

	useEffect(() => {
		setLanguage(props.defaultLanguage);
	}, [props.defaultLanguage]);

	useEffect(() => {
		return () => {
			if (previewUrl !== null) URL.revokeObjectURL(previewUrl);
		};
	}, [previewUrl]);

	const peaks = useMemo(() => computeWaveformPeaks(decoded?.channels[0], 48), [decoded]);

	const loadRawBytes = async (bytes: Uint8Array, label: string) => {
		const audio = await decodeBrowserAudioBytes(bytes);
		setDecoded(audio);
		setSourceName(label);
		setStartSec(0);
		setEndSec(Number(Math.min(audio.durationSec, 10).toFixed(2)));
		if (previewUrl !== null) {
			URL.revokeObjectURL(previewUrl);
			setPreviewUrl(null);
		}
	};

	const handlePickFile = async (event: ChangeEvent<HTMLInputElement>) => {
		const file = event.target.files?.[0];
		if (file === undefined) return;
		try {
			const buf = await file.arrayBuffer();
			await loadRawBytes(new Uint8Array(buf), file.name);
		} catch (error) {
			toast.error(t.t("trim_decode_failed"), errorMessage(error));
		}
	};

	const handleToggleRecord = async () => {
		if (recording) {
			recorderRef.current?.stop();
			setRecording(false);
			return;
		}
		if (typeof navigator === "undefined" || navigator.mediaDevices?.getUserMedia === undefined) {
			toast.error(t.t("trim_mic_unavailable"));
			return;
		}
		try {
			const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
			const chunks: BlobPart[] = [];
			const recorder = new MediaRecorder(stream);
			recorder.addEventListener("dataavailable", (e) => {
				if (e.data.size > 0) chunks.push(e.data);
			});
			recorder.addEventListener("stop", () => {
				for (const track of stream.getTracks()) track.stop();
				const blob = new Blob(chunks, { type: recorder.mimeType || "audio/webm" });
				void blob
					.arrayBuffer()
					.then((buf) => loadRawBytes(new Uint8Array(buf), "mic-reference.wav"))
					.catch((err) => toast.error(t.t("trim_decode_failed"), errorMessage(err)));
			});
			recorderRef.current = recorder;
			recorder.start();
			setRecording(true);
		} catch (error) {
			toast.error(t.t("trim_mic_unavailable"), errorMessage(error));
		}
	};

	const buildTrimmedWav = () => {
		if (decoded === null) return null;
		const sliced = sliceChannelSamples({
			channels: decoded.channels,
			endSec,
			maxDurationSec: 30,
			minDurationSec: 0.5,
			sampleRate: decoded.sampleRate,
			startSec,
		});
		return {
			sliced,
			wavBytes: encodeAudioChannelsToWav({
				channels: sliced.channels,
				sampleRate: sliced.sampleRate,
			}),
		};
	};

	const handlePreviewSelection = () => {
		const built = buildTrimmedWav();
		if (built === null) return;
		if (previewUrl !== null) URL.revokeObjectURL(previewUrl);
		const copy = built.wavBytes.buffer.slice(
			built.wavBytes.byteOffset,
			built.wavBytes.byteOffset + built.wavBytes.byteLength,
		) as ArrayBuffer;
		const url = URL.createObjectURL(new Blob([copy], { type: "audio/wav" }));
		setPreviewUrl(url);
	};

	const handleUploadTrimmed = async () => {
		const built = buildTrimmedWav();
		if (built === null) return;
		setUploading(true);
		try {
			const uploaded = await rpc.call<{
				readonly mediaId: string;
				readonly mimeType: string;
				readonly sha256: string;
			}>(SPEECH_REFS_UPLOAD_RPC, {
				base64: uint8ToDataUrlWav(built.wavBytes),
				fileName: `${slot}-${sourceName || "clip"}.wav`,
				mimeType: "audio/wav",
			});
			props.onClipUploaded(slot, {
				durationMs: built.sliced.durationMs,
				language,
				mediaId: uploaded.mediaId,
				mimeType: uploaded.mimeType,
				promptText: promptText.trim(),
				sha256: uploaded.sha256,
			});
			toast.success(t.t("trim_uploaded_toast"));
		} catch (error) {
			toast.error(t.t("trim_upload_failed"), errorMessage(error));
		} finally {
			setUploading(false);
		}
	};

	const totalSec = decoded?.durationSec ?? 0;
	const selectedDuration = Math.max(0, endSec - startSec).toFixed(2);

	return (
		<div className="space-y-3 rounded-lg border border-dashed border-border bg-sunk p-3">
			<div className="flex flex-wrap items-center justify-between gap-2">
				<span className="flex items-center gap-1.5 text-xs font-medium">
					<Scissors className="size-3.5" />
					{t.t("trim_heading")}
				</span>
				<div className="flex flex-wrap items-center gap-1.5">
					<label className="inline-flex cursor-pointer items-center gap-1.5 rounded-md border border-border bg-background px-2.5 py-1 text-xs font-medium hover:bg-hover">
						<Upload className="size-3.5" />
						{t.t("profiles_upload_ref")}
						<input accept="audio/*" className="hidden" type="file" onChange={handlePickFile} />
					</label>
					<Button size="sm" variant={recording ? "danger" : "outline"} onClick={handleToggleRecord}>
						{recording ? <Square className="size-3.5" /> : <Mic className="size-3.5" />}
						{recording ? t.t("trim_record_stop") : t.t("trim_record_start")}
					</Button>
				</div>
			</div>

			{decoded === null ? (
				<p className="text-xs text-muted-foreground">{t.t("trim_hint")}</p>
			) : (
				<div className="space-y-3">
					<div className="flex h-12 items-end gap-0.5 rounded-md border border-border bg-background px-2 py-1.5">
						{peaks.map((peak, idx) => {
							const ratioStart = totalSec > 0 ? startSec / totalSec : 0;
							const ratioEnd = totalSec > 0 ? endSec / totalSec : 1;
							const pos = (idx + 0.5) / peaks.length;
							const inside = pos >= ratioStart && pos <= ratioEnd;
							return (
								<div
									key={idx}
									className={`flex-1 rounded-sm transition-colors ${inside ? "bg-primary" : "bg-sunk"}`}
									style={{ height: `${Math.max(12, Math.round(peak * 100))}%` }}
								/>
							);
						})}
					</div>

					<div className="grid gap-2.5 sm:grid-cols-4">
						<Field label={t.t("trim_slot")}>
							<Select value={slot} onValueChange={(value) => setSlot(value as ClipSlotTarget)}>
								<SelectTrigger aria-label={t.t("trim_slot")}>
									<SelectValue />
								</SelectTrigger>
								<SelectContent>
									{([
									{ label: t.t("trim_slot_primary"), value: "primary" },
									...SPEECH_EMOTIONS.map((emotion) => ({ label: emotion, value: emotion })),
								]).map((option) => (
										<SelectItem key={option.value} value={option.value} label={option.label} {...("disabled" in option && option.disabled ? { disabled: true } : {})}>
											{option.label}
										</SelectItem>
									))}
								</SelectContent>
							</Select>
						</Field>
						<Field label={t.t("trim_start_sec")}>
							<Input
								value={String(startSec)}
								onChange={(v) => setStartSec(Math.max(0, Number.parseFloat(v) || 0))}
							/>
						</Field>
						<Field label={t.t("trim_end_sec")}>
							<Input
								value={String(endSec)}
								onChange={(v) =>
									setEndSec(Math.min(totalSec, Math.max(startSec + 0.5, Number.parseFloat(v) || 0)))
								}
							/>
						</Field>
						<Field label={t.t("profiles_ref_lang")}>
							<Select value={language} onValueChange={(value) => setLanguage(value as SpeechLanguage)}>
								<SelectTrigger aria-label={t.t("profiles_ref_lang")}>
									<SelectValue />
								</SelectTrigger>
								<SelectContent>
									{(SPEECH_LANGUAGES.map((lang) => ({ label: lang, value: lang }))).map((option) => (
										<SelectItem key={option.value} value={option.value} label={option.label} {...("disabled" in option && option.disabled ? { disabled: true } : {})}>
											{option.label}
										</SelectItem>
									))}
								</SelectContent>
							</Select>
						</Field>
					</div>

					<Field label={t.t("profiles_ref_prompt")}>
						<Input value={promptText} onChange={setPromptText} />
					</Field>

					<div className="flex flex-wrap items-center gap-2">
						<span className="font-mono text-xs text-muted-foreground">
							{sourceName} · {selectedDuration}s / {totalSec.toFixed(2)}s
						</span>
						<Button size="sm" variant="outline" onClick={handlePreviewSelection}>
							<Play className="size-3.5" />
							{t.t("trim_preview")}
						</Button>
						<Button disabled={uploading} size="sm" onClick={() => void handleUploadTrimmed()}>
							<Scissors className="size-3.5" />
							{t.t("trim_apply_upload")}
						</Button>
						{previewUrl !== null ? (
							<audio controls className="h-8" preload="metadata" src={previewUrl} />
						) : null}
					</div>
				</div>
			)}
		</div>
	);
}
