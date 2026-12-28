"use client";

import {
	Checkbox,
	Dialog,
	DialogContent,
	IconButton,
	Input,
	Tag,
} from "@tsukaima/ui";
import { Button } from "@tsukaima/ui/components/button";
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
		<Dialog
			open={open}
			onOpenChange={(next) => {
				if (!next) hangUp();
			}}
		>
			<DialogContent
				size="lg"
				title={sessionTitle}
				description={
					<span className="inline-flex max-w-full min-w-0 flex-wrap items-center gap-2 wrap-anywhere">
						<span>{m.voice_call_title()}</span>
						{voiceSummary.length > 0 ? <Tag>{voiceSummary}</Tag> : null}
						<span
							className={cn(
								"inline-flex items-center rounded-full px-2 py-0.5 text-xs font-medium",
								phase === "speaking"
									? "bg-accent-soft text-accent-ink"
									: phase === "thinking"
										? "bg-warning-soft text-warning"
										: "bg-sunk text-ink-soft",
							)}
						>
							{muted && phase === "listening" ? m.voice_call_muted_badge() : phaseLabel}
						</span>
					</span>
				}
				className="max-md:h-dvh max-md:max-h-dvh max-md:rounded-none"
				footer={
					<div className="flex w-full items-center justify-between gap-2">
						<Button
							type="button"
							size="sm"
							variant="secondary"
							leadingIcon={muted ? <MicOff aria-hidden="true" /> : <Mic aria-hidden="true" />}
							onClick={() => setMuted((prev) => !prev)}
						>
							{muted ? m.voice_call_unmute() : m.voice_call_mute()}
						</Button>
						<Button
							type="button"
							size="sm"
							variant="ghost"
							disabled={phase !== "speaking" && phase !== "thinking"}
							leadingIcon={<Square aria-hidden="true" />}
							onClick={interruptAssistant}
						>
							{m.voice_call_interrupt()}
						</Button>
						<Button
							type="button"
							size="sm"
							variant="danger"
							filled
							leadingIcon={<PhoneOff aria-hidden="true" />}
							onClick={hangUp}
						>
							{m.voice_call_hangup()}
						</Button>
					</div>
				}
			>
				<div className="flex flex-col items-center justify-center py-3">
					<div
						className={cn(
							"grid size-20 place-items-center rounded-full border-2 transition-transform duration-120",
							phase === "speaking"
								? "border-accent-line bg-accent-soft text-accent-ink"
								: muted
									? "border-border bg-sunk text-muted-foreground"
									: "border-line2 bg-sunk text-ink",
						)}
						style={{
							transform: `scale(${(1 + (phase === "speaking" ? 0.14 : micLevel * 0.25)).toFixed(3)})`,
						}}
					>
						{phase === "speaking" ? (
							<Volume2 aria-hidden="true" className="size-8" />
						) : muted ? (
							<MicOff aria-hidden="true" className="size-7" />
						) : (
							<Mic aria-hidden="true" className="size-7" />
						)}
					</div>
				</div>

				<div className="min-h-24 space-y-2 rounded-lg border border-border bg-sunk p-3 text-sm wrap-anywhere">
					{userTranscript.length === 0 && assistantCaption.length === 0 ? (
						<p className="text-muted-foreground">{m.voice_call_waiting_hint()}</p>
					) : (
						<>
							{userTranscript.length > 0 ? (
								<div>
									<span className="font-semibold text-muted-foreground">
										{m.voice_call_you()}:{" "}
									</span>
									<span className="text-ink">{userTranscript}</span>
								</div>
							) : null}
							{assistantCaption.length > 0 ? (
								<div>
									<span className="font-semibold text-accent-ink">
										{m.voice_call_assistant()}:{" "}
									</span>
									<span className="text-ink">{assistantCaption}</span>
								</div>
							) : null}
						</>
					)}
				</div>

				<form
					className="flex items-center gap-2"
					onSubmit={(event) => {
						event.preventDefault();
						submitTextTurn();
					}}
				>
					<Input
						value={textDraft}
						onValueChange={setTextDraft}
						placeholder={m.voice_call_text_placeholder()}
						aria-label={m.voice_call_text_placeholder()}
						className="min-w-0 flex-1"
					/>
					<IconButton
						type="submit"
						size="md"
						disabled={textDraft.trim().length === 0 || phase === "connecting"}
						label={m.voice_call_send_text()}
						icon={<Send aria-hidden="true" />}
					/>
				</form>

				<Checkbox
					checked={copilotOpen}
					onCheckedChange={setCopilotOpen}
					label={m.realtime_copilot_title()}
				/>
				{copilotOpen ? <RealtimeCopilotPanel conversationId={conversationId} /> : null}
			</DialogContent>
		</Dialog>
	);
}
