"use client";

import type { MessagePart } from "@tsukaima/contracts";
import { Button } from "@tsukaima/ui/components/motion/button";
import { FileText, Loader2, Mic, Send, X } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { orpc } from "@/lib/api";
import { errorMessage, useOptionalToast } from "@/lib/toast";
import { m } from "@/paraglide/messages";

const SPEECH_PLUGIN_ID = "speech-generation";

const PREFERRED_MIMES = [
	"audio/webm;codecs=opus",
	"audio/webm",
	"audio/ogg;codecs=opus",
	"audio/mp4",
] as const;

function pickRecorderMimeType(): string | undefined {
	if (typeof MediaRecorder === "undefined" || typeof MediaRecorder.isTypeSupported !== "function") {
		return undefined;
	}
	return PREFERRED_MIMES.find((candidate) => MediaRecorder.isTypeSupported(candidate));
}

function blobToDataUrl(blob: Blob): Promise<string> {
	return new Promise((resolve, reject) => {
		const reader = new FileReader();
		reader.addEventListener("load", () => resolve(String(reader.result ?? "")), { once: true });
		reader.addEventListener(
			"error",
			() => reject(reader.error ?? new Error("Failed to read recorded audio")),
			{ once: true },
		);
		reader.readAsDataURL(blob);
	});
}

function formatElapsedMs(ms: number): string {
	const totalSec = Math.max(0, Math.floor(ms / 1_000));
	const min = Math.floor(totalSec / 60);
	const sec = totalSec % 60;
	return `${min}:${String(sec).padStart(2, "0")}`;
}

interface TranscribeRpcResponse {
	readonly durationMs?: number;
	readonly mediaId?: string;
	readonly mimeType: string;
	readonly sha256?: string;
	readonly text: string;
	readonly transcribed: boolean;
}

export function VoiceComposerButton(props: {
	readonly disabled: boolean;
	readonly onAppendTranscript: (text: string) => void;
	readonly onSendVoice: (payload: {
		readonly parts: MessagePart[];
		readonly text: string;
	}) => Promise<void>;
}) {
	const toast = useOptionalToast();
	const [phase, setPhase] = useState<"idle" | "recording" | "processing">("idle");
	const [elapsedMs, setElapsedMs] = useState(0);
	const startedAtRef = useRef(0);
	const recorderRef = useRef<MediaRecorder | null>(null);
	const streamRef = useRef<MediaStream | null>(null);
	const chunksRef = useRef<BlobPart[]>([]);
	const actionRef = useRef<"cancel" | "transcribe" | "send">("cancel");

	const cleanupStream = () => {
		if (streamRef.current !== null) {
			for (const track of streamRef.current.getTracks()) track.stop();
			streamRef.current = null;
		}
		recorderRef.current = null;
	};

	useEffect(() => {
		return () => cleanupStream();
	}, []);

	useEffect(() => {
		if (phase !== "recording") return;
		const timer = setInterval(() => {
			setElapsedMs(Date.now() - startedAtRef.current);
		}, 250);
		return () => clearInterval(timer);
	}, [phase]);

	const finishRecording = async (action: "transcribe" | "send", blob: Blob, durationMs: number) => {
		setPhase("processing");
		try {
			const base64 = await blobToDataUrl(blob);
			const mimeType = (blob.type.split(";")[0] || "audio/webm").trim();
			const res = (await orpc.admin.plugins.rpc.call({
				input: {
					allowUnconfigured: action === "send",
					base64,
					durationMs,
					fileName: "webui-voice.webm",
					mimeType,
					storeMedia: action === "send",
				},
				method: "transcribe",
				pluginId: SPEECH_PLUGIN_ID,
			})) as TranscribeRpcResponse;

			const transcript = res.text.trim();
			if (action === "transcribe") {
				if (transcript.length === 0) {
					toast?.info(m.composer_voice_empty());
				} else {
					props.onAppendTranscript(transcript);
				}
				return;
			}

			if (!res.mediaId) {
				throw new Error("Voice recording could not be stored in MediaService");
			}
			const audioPart: MessagePart = {
				...(durationMs > 0 ? { durationMs } : {}),
				mediaId: res.mediaId,
				mimeType: res.mimeType || mimeType,
				...(res.sha256 ? { sha256: res.sha256 } : {}),
				...(transcript.length > 0
					? { transcript, transcriptStatus: "ok" as const }
					: { transcriptStatus: "skipped" as const }),
				type: "audio",
			};
			await props.onSendVoice({
				parts: [audioPart],
				text: transcript.length > 0 ? transcript : "[audio]",
			});
		} catch (error) {
			toast?.error(m.composer_voice_failed(), { description: errorMessage(error) });
		} finally {
			setPhase("idle");
			setElapsedMs(0);
		}
	};

	const startRecording = async () => {
		if (typeof navigator === "undefined" || navigator.mediaDevices?.getUserMedia === undefined) {
			toast?.error(m.composer_voice_unavailable());
			return;
		}
		try {
			const stream = await navigator.mediaDevices.getUserMedia({
				audio: {
					autoGainControl: true,
					echoCancellation: true,
					noiseSuppression: true,
				},
			});
			const preferredMime = pickRecorderMimeType();
			const recorder =
				preferredMime === undefined
					? new MediaRecorder(stream)
					: new MediaRecorder(stream, { mimeType: preferredMime });
			chunksRef.current = [];
			actionRef.current = "cancel";
			startedAtRef.current = Date.now();
			streamRef.current = stream;
			recorderRef.current = recorder;

			recorder.addEventListener("dataavailable", (event) => {
				if (event.data.size > 0) chunksRef.current.push(event.data);
			});
			recorder.addEventListener("stop", () => {
				const chosen = actionRef.current;
				const durationMs = Math.max(200, Date.now() - startedAtRef.current);
				const mime = recorder.mimeType || preferredMime || "audio/webm";
				const blob = new Blob(chunksRef.current, { type: mime });
				chunksRef.current = [];
				cleanupStream();
				if (chosen === "cancel" || blob.size === 0) {
					setPhase("idle");
					setElapsedMs(0);
					return;
				}
				void finishRecording(chosen, blob, durationMs);
			});

			recorder.start();
			setElapsedMs(0);
			setPhase("recording");
		} catch (error) {
			cleanupStream();
			toast?.error(m.composer_voice_unavailable(), { description: errorMessage(error) });
		}
	};

	const stopWithAction = (action: "cancel" | "transcribe" | "send") => {
		actionRef.current = action;
		if (recorderRef.current !== null && recorderRef.current.state !== "inactive") {
			recorderRef.current.stop();
		} else {
			cleanupStream();
			setPhase("idle");
		}
	};

	if (phase === "processing") {
		return (
			<span className="inline-flex h-7 items-center gap-1 rounded-md bg-muted px-2 text-[11px] text-muted-foreground">
				<Loader2 className="size-3.5 animate-spin" />
				{m.composer_voice_transcribing()}
			</span>
		);
	}

	if (phase === "recording") {
		return (
			<span className="inline-flex h-7 items-center gap-1 rounded-md border border-destructive/40 bg-destructive/10 px-1.5 text-[11px] text-foreground">
				<span className="size-2 animate-pulse rounded-full bg-destructive" />
				<span className="font-mono text-[11px]">{formatElapsedMs(elapsedMs)}</span>
				<Button
					type="button"
					variant="ghost"
					size="icon"
					aria-label={m.composer_voice_to_text()}
					title={m.composer_voice_to_text()}
					onClick={() => stopWithAction("transcribe")}
					className="size-6 rounded"
				>
					<FileText className="size-3.5" />
				</Button>
				<Button
					type="button"
					variant="ghost"
					size="icon"
					aria-label={m.composer_voice_send()}
					title={m.composer_voice_send()}
					onClick={() => stopWithAction("send")}
					className="size-6 rounded text-primary"
				>
					<Send className="size-3.5" />
				</Button>
				<Button
					type="button"
					variant="ghost"
					size="icon"
					aria-label={m.composer_voice_cancel()}
					title={m.composer_voice_cancel()}
					onClick={() => stopWithAction("cancel")}
					className="size-6 rounded text-muted-foreground"
				>
					<X className="size-3.5" />
				</Button>
			</span>
		);
	}

	return (
		<Button
			type="button"
			variant="ghost"
			size="icon"
			disabled={props.disabled}
			aria-label={m.composer_voice_record()}
			title={m.composer_voice_record()}
			onClick={() => void startRecording()}
			className="size-7 rounded-md"
		>
			<Mic className="size-4" />
		</Button>
	);
}
