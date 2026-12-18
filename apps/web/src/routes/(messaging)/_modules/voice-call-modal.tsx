"use client";

import { Button } from "@tsukaima/ui/components/motion/button";
import { cn } from "@tsukaima/ui/lib/utils";
import { Mic, MicOff, PhoneOff, Send, Square, Volume2 } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { runtimeWsUrl } from "@/lib/runtime-url";
import { errorMessage, useOptionalToast } from "@/lib/toast";
import { m } from "@/paraglide/messages";
import {
	SentenceAudioQueue,
	startMicPcmStream,
	type MicPcmStreamController,
} from "./voice-call-audio";
import { RealtimeCopilotPanel } from "./realtime-copilot-panel";

const VOICE_STREAM_WS_PATH = "/ws/plugins/speech-generation/stream";

type CallPhase = "connecting" | "listening" | "thinking" | "speaking";

interface SessionReadyMeta {
	readonly backendId?: string;
	readonly personaName?: string;
	readonly voiceProfileId?: string;
	readonly voiceProfileName?: string;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
	return typeof value === "object" && value !== null && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: undefined;
}

export function VoiceCallModal(props: {
	readonly conversationId: string;
	readonly onClose: () => void;
	readonly open: boolean;
	readonly sessionTitle: string;
}) {
	const { conversationId, onClose, open, sessionTitle } = props;
	const toast = useOptionalToast();
	const [phase, setPhase] = useState<CallPhase>("connecting");
	const [muted, setMuted] = useState(false);
	const [micLevel, setMicLevel] = useState(0);
	const [meta, setMeta] = useState<SessionReadyMeta>({});
	const [userTranscript, setUserTranscript] = useState("");
	const [assistantCaption, setAssistantCaption] = useState("");
	const [textDraft, setTextDraft] = useState("");
	const [copilotOpen, setCopilotOpen] = useState(false);

	const wsRef = useRef<WebSocket | null>(null);
	const micRef = useRef<MicPcmStreamController | null>(null);
	const queueRef = useRef<SentenceAudioQueue | null>(null);
	const mutedRef = useRef(false);
	const pendingMimeRef = useRef("audio/mpeg");
	const activeTurnIdRef = useRef<string | null>(null);

	useEffect(() => {
		mutedRef.current = muted;
	}, [muted]);

	const hangUp = useCallback(() => {
		const ws = wsRef.current;
		wsRef.current = null;
		if (ws !== null && ws.readyState === WebSocket.OPEN) {
			try {
				ws.send(JSON.stringify({ type: "session.stop" }));
			} catch {}
		}
		try {
			ws?.close(1000, "hangup");
		} catch {}
		micRef.current?.stop();
		micRef.current = null;
		queueRef.current?.dispose();
		queueRef.current = null;
		onClose();
	}, [onClose]);

	const interruptAssistant = useCallback(() => {
		queueRef.current?.clear();
		const ws = wsRef.current;
		if (ws !== null && ws.readyState === WebSocket.OPEN) {
			ws.send(JSON.stringify({ type: "tts.interrupt" }));
		}
		setPhase("listening");
	}, []);

	const submitTextTurn = useCallback(() => {
		const trimmed = textDraft.trim();
		const ws = wsRef.current;
		if (trimmed.length === 0 || ws === null || ws.readyState !== WebSocket.OPEN) return;
		queueRef.current?.clear();
		setTextDraft("");
		setAssistantCaption("");
		setUserTranscript(trimmed);
		setPhase("thinking");
		ws.send(JSON.stringify({ text: trimmed, type: "text.turn" }));
	}, [textDraft]);

	useEffect(() => {
		if (!open) return undefined;
		let cancelled = false;
		setPhase("connecting");
		setMeta({});
		setUserTranscript("");
		setAssistantCaption("");
		setMicLevel(0);

		const audioQueue = new SentenceAudioQueue({
			onPlayingChange: (playing) => {
				if (cancelled) return;
				setPhase((prev) => (playing ? "speaking" : prev === "speaking" ? "listening" : prev));
			},
		});
		queueRef.current = audioQueue;

		const ws = new WebSocket(runtimeWsUrl(VOICE_STREAM_WS_PATH));
		ws.binaryType = "arraybuffer";
		wsRef.current = ws;

		ws.addEventListener("open", () => {
			if (cancelled) return;
			ws.send(
				JSON.stringify({
					conversationId,
					sampleRate: 16_000,
					type: "session.start",
				}),
			);
			void startMicPcmStream({
				isMuted: () => mutedRef.current,
				onLevel: (rms) => {
					if (!cancelled) setMicLevel(Math.min(1, rms * 6));
				},
				onPcmChunk: (pcmBytes) => {
					if (ws.readyState === WebSocket.OPEN) {
						ws.send(pcmBytes);
					}
				},
				targetSampleRate: 16_000,
			})
				.then((controller) => {
					if (cancelled) {
						controller.stop();
						return;
					}
					micRef.current = controller;
				})
				.catch((error: unknown) => {
					if (!cancelled) {
						setMuted(true);
						toast?.error(`${m.composer_voice_unavailable()}: ${errorMessage(error)}`);
					}
				});
		});

		ws.addEventListener("message", (event: MessageEvent) => {
			if (cancelled) return;
			if (event.data instanceof ArrayBuffer) {
				audioQueue.enqueue(new Uint8Array(event.data), pendingMimeRef.current);
				return;
			}
			if (typeof event.data !== "string") return;
			let decoded: unknown;
			try {
				decoded = JSON.parse(event.data);
			} catch {
				return;
			}
			const frame = asRecord(decoded);
			const type = typeof frame?.type === "string" ? frame.type : "";

			switch (type) {
				case "session.ready": {
					setMeta({
						...(typeof frame?.backendId === "string" ? { backendId: frame.backendId } : {}),
						...(typeof frame?.personaName === "string" ? { personaName: frame.personaName } : {}),
						...(typeof frame?.voiceProfileId === "string"
							? { voiceProfileId: frame.voiceProfileId }
							: {}),
						...(typeof frame?.voiceProfileName === "string"
							? { voiceProfileName: frame.voiceProfileName }
							: {}),
					});
					setPhase("listening");
					break;
				}
				case "vad.speech_start": {
					audioQueue.clear();
					setPhase("listening");
					break;
				}
				case "vad.speech_end": {
					setPhase("thinking");
					break;
				}
				case "stt.transcript": {
					const text = typeof frame?.text === "string" ? frame.text : "";
					const turnId = typeof frame?.turnId === "string" ? frame.turnId : null;
					activeTurnIdRef.current = turnId;
					setUserTranscript(text);
					if (text.trim().length > 0) {
						setAssistantCaption("");
						setPhase("thinking");
					} else {
						setPhase("listening");
					}
					break;
				}
				case "llm.delta": {
					const delta = typeof frame?.delta === "string" ? frame.delta : "";
					const turnId = typeof frame?.turnId === "string" ? frame.turnId : null;
					if (turnId !== null && activeTurnIdRef.current !== turnId) {
						activeTurnIdRef.current = turnId;
						setAssistantCaption(delta);
					} else {
						setAssistantCaption((prev) => prev + delta);
					}
					break;
				}
				case "tts.sentence_start": {
					if (typeof frame?.mimeType === "string" && frame.mimeType.length > 0) {
						pendingMimeRef.current = frame.mimeType;
					}
					break;
				}
				case "tts.interrupted": {
					audioQueue.clear();
					setPhase("listening");
					break;
				}
				case "turn.complete": {
					if (!audioQueue.playing) {
						setPhase("listening");
					}
					break;
				}
				case "error": {
					const msg = typeof frame?.message === "string" ? frame.message : "Stream error";
					toast?.error(`${m.composer_voice_failed()}: ${msg}`);
					if (!audioQueue.playing) setPhase("listening");
					break;
				}
			}
		});

		ws.addEventListener("close", () => {
			if (!cancelled) {
				toast?.info(m.voice_call_ws_closed());
			}
		});

		return () => {
			cancelled = true;
			wsRef.current = null;
			try {
				ws.close(1000, "unmount");
			} catch {}
			micRef.current?.stop();
			micRef.current = null;
			audioQueue.dispose();
			queueRef.current = null;
		};
	}, [conversationId, open, toast]);

	if (!open) return null;

	const phaseLabel =
		phase === "connecting"
			? m.voice_call_connecting()
			: phase === "thinking"
				? m.voice_call_thinking()
				: phase === "speaking"
					? m.voice_call_speaking()
					: m.voice_call_listening();

	const voiceSummary = [meta.personaName, meta.voiceProfileName ?? meta.voiceProfileId]
		.filter((part): part is string => typeof part === "string" && part.length > 0)
		.join(" · ");

	return (
		<div
			role="dialog"
			aria-modal="true"
			aria-label={m.voice_call_title()}
			className="fixed inset-0 z-50 grid place-items-center bg-black/55 px-4 backdrop-blur-xs"
		>
			<div className="flex max-h-[85vh] w-full max-w-md flex-col gap-4 overflow-y-auto rounded-xl border border-border bg-background p-5 shadow-2xl">
				<div className="flex items-start justify-between gap-3">
					<div className="min-w-0">
						<div className="text-[11px] font-medium uppercase tracking-wider text-muted-foreground">
							{m.voice_call_title()}
						</div>
						<h2 className="truncate text-base font-semibold text-ink">{sessionTitle}</h2>
						{voiceSummary.length > 0 ? (
							<div className="mt-0.5 truncate font-mono text-[11px] text-muted-foreground">
								{voiceSummary}
							</div>
						) : null}
					</div>
					<span
						className={cn(
							"shrink-0 rounded-full border px-2.5 py-0.5 text-[11px] font-medium",
							phase === "speaking"
								? "border-primary/40 bg-primary/10 text-primary"
								: phase === "thinking"
									? "border-amber-500/40 bg-amber-500/10 text-amber-600 dark:text-amber-400"
									: "border-border bg-muted/50 text-foreground",
						)}
					>
						{muted && phase === "listening" ? m.voice_call_muted_badge() : phaseLabel}
					</span>
				</div>

				<div className="flex flex-col items-center justify-center py-4">
					<div
						className={cn(
							"grid size-20 place-items-center rounded-full border-2 transition-transform duration-100",
							phase === "speaking"
								? "border-primary bg-primary/10 text-primary"
								: muted
									? "border-border bg-muted/40 text-muted-foreground"
									: "border-foreground/30 bg-muted/30 text-ink",
						)}
						style={{
							transform: `scale(${(1 + (phase === "speaking" ? 0.14 : micLevel * 0.25)).toFixed(3)})`,
						}}
					>
						{phase === "speaking" ? (
							<Volume2 className="size-8" />
						) : muted ? (
							<MicOff className="size-7" />
						) : (
							<Mic className="size-7" />
						)}
					</div>
				</div>

				<div className="min-h-24 space-y-2 rounded-lg border border-border/80 bg-muted/25 p-3 text-xs">
					{userTranscript.length === 0 && assistantCaption.length === 0 ? (
						<p className="text-muted-foreground">{m.voice_call_waiting_hint()}</p>
					) : (
						<>
							{userTranscript.length > 0 ? (
								<div>
									<span className="font-semibold text-muted-foreground">
										{m.voice_call_you()}:{" "}
									</span>
									<span className="text-foreground">{userTranscript}</span>
								</div>
							) : null}
							{assistantCaption.length > 0 ? (
								<div>
									<span className="font-semibold text-primary">{m.voice_call_assistant()}: </span>
									<span className="text-ink">{assistantCaption}</span>
								</div>
							) : null}
						</>
					)}
				</div>

				<form
					className="flex items-center gap-1.5"
					onSubmit={(event) => {
						event.preventDefault();
						submitTextTurn();
					}}
				>
					<input
						type="text"
						value={textDraft}
						onChange={(event) => setTextDraft(event.target.value)}
						placeholder={m.voice_call_text_placeholder()}
						className="h-8 min-w-0 flex-1 rounded-md border border-border bg-background px-2.5 text-xs text-foreground outline-none focus:border-foreground/50"
					/>
					<Button
						type="submit"
						size="xs"
						variant="secondary"
						disabled={textDraft.trim().length === 0 || phase === "connecting"}
						aria-label={m.voice_call_send_text()}
						title={m.voice_call_send_text()}
					>
						<Send className="size-3.5" />
					</Button>
				</form>

				<div className="flex items-center justify-between gap-2 pt-1">
					<Button
						type="button"
						size="sm"
						variant={muted ? "secondary" : "outline"}
						onClick={() => setMuted((prev) => !prev)}
					>
						{muted ? <MicOff className="size-3.5" /> : <Mic className="size-3.5" />}
						{muted ? m.voice_call_unmute() : m.voice_call_mute()}
					</Button>
					<Button
						type="button"
						size="sm"
						variant="ghost"
						disabled={phase !== "speaking" && phase !== "thinking"}
						onClick={interruptAssistant}
					>
						<Square className="size-3.5" />
						{m.voice_call_interrupt()}
					</Button>
					<Button type="button" size="sm" variant="danger" onClick={hangUp}>
						<PhoneOff className="size-3.5" />
						{m.voice_call_hangup()}
					</Button>
				</div>

				<label className="flex items-center gap-1.5 self-start text-[11px] font-medium text-muted-foreground">
					<input type="checkbox" checked={copilotOpen} onChange={() => setCopilotOpen((v) => !v)} />
					{m.realtime_copilot_title()}
				</label>
				{copilotOpen ? <RealtimeCopilotPanel conversationId={conversationId} /> : null}
			</div>
		</div>
	);
}
