import { randomUUID } from "node:crypto";
import {
	MEDIA_ROUTING_POLICIES_BINDING,
	MODEL_CAPABILITIES,
	PERSONA_VOICE_RESOLVER_BINDING,
	type PluginContext,
	type PluginIngressPrincipal,
	type PluginIngressRegistry,
	type PluginIngressSocket,
	type PluginModelCompleteMessage,
	type PluginPersonaVoiceResolverPort,
	type PluginRoutingPoliciesPort,
} from "@tsukaima/sdk";
import { encodeInt16PcmToWav } from "./audio-wav-trim.ts";
import type { SpeechGenerationConfig } from "./config.ts";
import { SPEECH_STREAM_INGRESS_SUBPATH } from "./manifest.ts";
import { RealtimePcmVad } from "./realtime-vad.ts";
import { IncrementalSentenceSplitter } from "./sentence-splitter.ts";
import type { SpeechSynthesizerService } from "./service.ts";
import { decodeBase64AudioPayload, type SpeechTranscribeService } from "./transcribe.ts";

const REALTIME_VOICE_SYSTEM_INSTRUCTION =
	"You are in a live full-duplex voice conversation. Reply naturally, concisely, and conversationally for spoken synthesis (1-4 short sentences unless asked for detail). Avoid Markdown tables, URLs, or code blocks.";

interface ActiveTurnHandle {
	readonly controller: AbortController;
	readonly turnId: string;
}

interface RealtimeSessionState {
	activeTurn?: ActiveTurnHandle | undefined;
	backendId?: string | undefined;
	conversationId?: string | undefined;
	history: Array<{ content: string; role: "assistant" | "user" }>;
	readonly principal: PluginIngressPrincipal;
	sampleRate: number;
	readonly sessionId: string;
	started: boolean;
	vad?: RealtimePcmVad | undefined;
	voiceProfileId?: string | undefined;
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
	return typeof value === "object" && value !== null && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: undefined;
}

function sendJson(
	socket: PluginIngressSocket<RealtimeSessionState>,
	frame: Record<string, unknown>,
): void {
	try {
		socket.send(JSON.stringify(frame));
	} catch {
		// Socket may already be closing during client disconnect.
	}
}

export class RealtimeVoiceStreamGateway {
	readonly #context: PluginContext;
	readonly #getConfig: () => SpeechGenerationConfig;
	readonly #ingress: PluginIngressRegistry | undefined;
	readonly #synthesizer: SpeechSynthesizerService;
	readonly #transcriber: SpeechTranscribeService;
	#disposeRoute: (() => void) | undefined;

	constructor(options: {
		readonly context: PluginContext;
		readonly getConfig: () => SpeechGenerationConfig;
		readonly ingress: PluginIngressRegistry | undefined;
		readonly synthesizer: SpeechSynthesizerService;
		readonly transcriber: SpeechTranscribeService;
	}) {
		this.#context = options.context;
		this.#getConfig = options.getConfig;
		this.#ingress = options.ingress;
		this.#synthesizer = options.synthesizer;
		this.#transcriber = options.transcriber;
	}

	get available(): boolean {
		return this.#ingress !== undefined && this.#disposeRoute !== undefined;
	}

	get wsPath(): string | undefined {
		return this.#ingress?.wsPath(SPEECH_STREAM_INGRESS_SUBPATH);
	}

	mount(): void {
		if (this.#ingress === undefined || this.#disposeRoute !== undefined) return;
		this.#disposeRoute = this.#ingress.registerWebSocket<RealtimeSessionState>(
			SPEECH_STREAM_INGRESS_SUBPATH,
			{
				auth: {
					mode: "scoped",
					scope: this.#ingress.defaultScope,
				},
				close: (socket) => {
					socket.state.activeTurn?.controller.abort("socket_closed");
					socket.state.activeTurn = undefined;
					socket.state.vad?.reset();
				},
				createInitialState: (principal): RealtimeSessionState => ({
					history: [],
					principal,
					sampleRate: 16_000,
					sessionId: `rvs_${randomUUID()}`,
					started: false,
				}),
				maxPayloadBytes: 8 * 1024 * 1024,
				message: async (socket, payload) => {
					await this.#handleMessage(socket, payload);
				},
			},
		);
	}

	dispose(): void {
		this.#disposeRoute?.();
		this.#disposeRoute = undefined;
	}

	async #handleMessage(
		socket: PluginIngressSocket<RealtimeSessionState>,
		payload: string | Uint8Array,
	): Promise<void> {
		if (!this.#getConfig().enabled) {
			sendJson(socket, {
				code: "SPEECH_DISABLED",
				message: "speech-generation plugin is disabled",
				type: "error",
			});
			return;
		}

		if (payload instanceof Uint8Array) {
			if (!socket.state.started || socket.state.vad === undefined) {
				await this.#startSession(socket, {});
			}
			socket.state.vad?.pushPcmBytes(payload);
			return;
		}

		let parsed: unknown;
		try {
			parsed = JSON.parse(payload);
		} catch {
			sendJson(socket, {
				code: "INVALID_JSON",
				message: "Expected valid JSON control frame",
				type: "error",
			});
			return;
		}
		const frame = asRecord(parsed);
		const type = typeof frame?.type === "string" ? frame.type : "";

		switch (type) {
			case "ping": {
				sendJson(socket, { timestamp: Date.now(), type: "pong" });
				return;
			}
			case "session.start": {
				await this.#startSession(socket, frame ?? {});
				return;
			}
			case "vad.speech_start": {
				this.#interruptActiveTurn(socket, "barge-in");
				return;
			}
			case "vad.speech_end": {
				socket.state.vad?.flushUtterance();
				return;
			}
			case "tts.interrupt": {
				this.#interruptActiveTurn(socket, "client_interrupt");
				return;
			}
			case "audio.utterance": {
				if (!socket.state.started) await this.#startSession(socket, {});
				this.#interruptActiveTurn(socket, "barge-in");
				const base64 = typeof frame?.base64 === "string" ? frame.base64 : "";
				if (base64.trim().length === 0) {
					sendJson(socket, {
						code: "EMPTY_AUDIO",
						message: "audio.utterance requires base64 audio bytes",
						type: "error",
					});
					return;
				}
				const decoded = decodeBase64AudioPayload(base64);
				const explicitMime =
					typeof frame?.mimeType === "string" && frame.mimeType.trim().length > 0
						? frame.mimeType.trim()
						: undefined;
				void this.#runAudioTurn(socket, {
					audioBytes: decoded.bytes,
					...(typeof frame?.durationMs === "number" ? { durationMs: frame.durationMs } : {}),
					mimeType: explicitMime ?? decoded.detectedMime ?? "audio/webm",
				});
				return;
			}
			case "text.turn": {
				if (!socket.state.started) await this.#startSession(socket, {});
				const text = typeof frame?.text === "string" ? frame.text.trim() : "";
				if (text.length === 0) return;
				this.#interruptActiveTurn(socket, "barge-in");
				void this.#runTextTurn(socket, text);
				return;
			}
			case "session.stop": {
				this.#interruptActiveTurn(socket, "session_stopped");
				socket.state.vad?.reset();
				socket.close(1000, "session_stopped");
				return;
			}
			default: {
				sendJson(socket, {
					code: "UNKNOWN_FRAME",
					message: `Unsupported control frame "${type}"`,
					type: "error",
				});
			}
		}
	}

	async #startSession(
		socket: PluginIngressSocket<RealtimeSessionState>,
		frame: Record<string, unknown>,
	): Promise<void> {
		this.#interruptActiveTurn(socket, "session_restart");
		const conversationId =
			typeof frame.conversationId === "string" && frame.conversationId.trim().length > 0
				? frame.conversationId.trim()
				: undefined;
		const voiceProfileId =
			typeof frame.voiceProfileId === "string" && frame.voiceProfileId.trim().length > 0
				? frame.voiceProfileId.trim()
				: undefined;
		const backendId =
			typeof frame.backendId === "string" && frame.backendId.trim().length > 0
				? frame.backendId.trim()
				: undefined;
		const sampleRate =
			typeof frame.sampleRate === "number" && Number.isFinite(frame.sampleRate)
				? Math.max(8_000, Math.min(48_000, Math.trunc(frame.sampleRate)))
				: 16_000;

		socket.state.conversationId = conversationId;
		socket.state.voiceProfileId = voiceProfileId;
		socket.state.backendId = backendId;
		socket.state.sampleRate = sampleRate;
		socket.state.started = true;
		socket.state.vad = new RealtimePcmVad(
			{
				onSpeechEnd: (pcm16, durationMs) => {
					sendJson(socket, { durationMs, type: "vad.speech_end" });
					const wavBytes = encodeInt16PcmToWav(pcm16, socket.state.sampleRate, 1);
					void this.#runAudioTurn(socket, {
						audioBytes: wavBytes,
						durationMs,
						mimeType: "audio/wav",
					});
				},
				onSpeechStart: (rms) => {
					this.#interruptActiveTurn(socket, "barge-in");
					sendJson(socket, { rms: Number(rms.toFixed(4)), type: "vad.speech_start" });
				},
			},
			{
				sampleRate,
				...(typeof frame.silenceHoldMs === "number" ? { silenceHoldMs: frame.silenceHoldMs } : {}),
				...(typeof frame.vadThreshold === "number" ? { threshold: frame.vadThreshold } : {}),
			},
		);

		const target = await this.#synthesizer
			.resolveTarget({
				backendId,
				conversationId,
				voiceProfileId,
			})
			.catch(() => undefined);

		sendJson(socket, {
			backendId: target?.backend.id ?? backendId ?? this.#getConfig().defaultBackendId,
			...(conversationId === undefined ? {} : { conversationId }),
			...(target?.personaName === undefined ? {} : { personaName: target.personaName }),
			sampleRate,
			sessionId: socket.state.sessionId,
			type: "session.ready",
			...(target?.profile?.id !== undefined
				? { voiceProfileId: target.profile.id, voiceProfileName: target.profile.name }
				: voiceProfileId !== undefined
					? { voiceProfileId }
					: {}),
		});
	}

	#interruptActiveTurn(socket: PluginIngressSocket<RealtimeSessionState>, reason: string): void {
		const active = socket.state.activeTurn;
		if (active === undefined) return;
		socket.state.activeTurn = undefined;
		active.controller.abort(reason);
		sendJson(socket, {
			reason,
			turnId: active.turnId,
			type: "tts.interrupted",
		});
	}

	async #runAudioTurn(
		socket: PluginIngressSocket<RealtimeSessionState>,
		input: {
			readonly audioBytes: Uint8Array;
			readonly durationMs?: number | undefined;
			readonly mimeType: string;
		},
	): Promise<void> {
		const turnId = `turn_${randomUUID()}`;
		const controller = new AbortController();
		socket.state.activeTurn = { controller, turnId };

		try {
			const stt = await this.#transcriber.transcribe({
				audio: input.audioBytes,
				...(input.durationMs === undefined ? {} : { durationMs: input.durationMs }),
				mimeType: input.mimeType,
				signal: controller.signal,
				storeMedia: false,
			});
			if (controller.signal.aborted) return;
			const spoken = stt.text.trim();
			sendJson(socket, {
				...(stt.language === undefined ? {} : { language: stt.language }),
				text: spoken,
				turnId,
				type: "stt.transcript",
			});
			if (spoken.length === 0) return;
			await this.#streamAssistantReply(socket, {
				controller,
				turnId,
				userText: spoken,
			});
		} catch (error) {
			if (controller.signal.aborted) return;
			sendJson(socket, {
				code: "TURN_FAILED",
				message: error instanceof Error ? error.message : String(error),
				turnId,
				type: "error",
			});
		} finally {
			if (socket.state.activeTurn?.turnId === turnId) {
				socket.state.activeTurn = undefined;
			}
		}
	}

	async #runTextTurn(
		socket: PluginIngressSocket<RealtimeSessionState>,
		userText: string,
	): Promise<void> {
		const turnId = `turn_${randomUUID()}`;
		const controller = new AbortController();
		socket.state.activeTurn = { controller, turnId };
		try {
			sendJson(socket, { text: userText, turnId, type: "stt.transcript" });
			await this.#streamAssistantReply(socket, { controller, turnId, userText });
		} catch (error) {
			if (controller.signal.aborted) return;
			sendJson(socket, {
				code: "TURN_FAILED",
				message: error instanceof Error ? error.message : String(error),
				turnId,
				type: "error",
			});
		} finally {
			if (socket.state.activeTurn?.turnId === turnId) {
				socket.state.activeTurn = undefined;
			}
		}
	}

	async #buildPromptMessages(
		state: RealtimeSessionState,
		userText: string,
	): Promise<readonly PluginModelCompleteMessage[]> {
		const messages: PluginModelCompleteMessage[] = [];
		const personaResolver = this.#context.dependencies?.get<PluginPersonaVoiceResolverPort>(
			PERSONA_VOICE_RESOLVER_BINDING,
		);
		const persona =
			state.conversationId !== undefined && personaResolver !== undefined
				? await personaResolver.resolveForConversation(state.conversationId).catch(() => undefined)
				: undefined;
		const systemParts = [REALTIME_VOICE_SYSTEM_INSTRUCTION];
		if (persona?.personaPrompt && persona.personaPrompt.trim().length > 0) {
			systemParts.unshift(persona.personaPrompt.trim());
		}
		messages.push({ content: systemParts.join("\n\n"), role: "system" });

		if (
			state.history.length === 0 &&
			state.conversationId !== undefined &&
			this.#context.conversations !== undefined
		) {
			const recent = await this.#context.conversations
				.recentMessages(state.conversationId, 10)
				.catch(() => []);
			for (const row of recent) {
				const text = row.textPreview.trim();
				if (text.length === 0 || row.direction === "system") continue;
				messages.push({
					content: text,
					role: row.direction === "outbound" ? "assistant" : "user",
				});
			}
		}

		for (const item of state.history.slice(-12)) {
			messages.push({ content: item.content, role: item.role });
		}
		messages.push({ content: userText, role: "user" });
		return messages;
	}

	async #streamAssistantReply(
		socket: PluginIngressSocket<RealtimeSessionState>,
		input: {
			readonly controller: AbortController;
			readonly turnId: string;
			readonly userText: string;
		},
	): Promise<void> {
		const { controller, turnId, userText } = input;
		const splitter = new IncrementalSentenceSplitter();
		let sentenceIndex = 0;
		let streamedAnyDelta = false;
		let synthesisChain: Promise<void> = Promise.resolve();

		const enqueueSentence = (sentence: string): void => {
			const currentIndex = sentenceIndex;
			sentenceIndex += 1;
			synthesisChain = synthesisChain.then(async () => {
				if (controller.signal.aborted) return;
				const outcome = await this.#synthesizer.synthesize({
					...(socket.state.backendId === undefined ? {} : { backendId: socket.state.backendId }),
					...(socket.state.conversationId === undefined
						? {}
						: { conversationId: socket.state.conversationId }),
					isAutoReply: false,
					signal: controller.signal,
					text: sentence,
					...(socket.state.voiceProfileId === undefined
						? {}
						: { voiceProfileId: socket.state.voiceProfileId }),
				});
				if (controller.signal.aborted || outcome.skipped) return;
				sendJson(socket, {
					byteLength: outcome.audio.byteLength,
					...(outcome.emotion === undefined ? {} : { emotion: outcome.emotion }),
					mimeType: outcome.mimeType,
					sentenceIndex: currentIndex,
					text: outcome.sanitizedText,
					turnId,
					type: "tts.sentence_start",
				});
				if (controller.signal.aborted) return;
				try {
					socket.send(outcome.audio);
				} catch {
					return;
				}
				sendJson(socket, {
					...(outcome.durationMs === undefined ? {} : { durationMs: outcome.durationMs }),
					mediaId: outcome.media.id,
					sentenceIndex: currentIndex,
					turnId,
					type: "tts.sentence_end",
				});
			});
		};

		const promptMessages = await this.#buildPromptMessages(socket.state, userText);
		if (controller.signal.aborted) return;

		const routingPort = this.#context.dependencies?.get<PluginRoutingPoliciesPort>(
			MEDIA_ROUTING_POLICIES_BINDING,
		);
		const chatPolicy = (routingPort?.list() ?? []).find(
			(entry) => entry.capability === MODEL_CAPABILITIES.basicChat || entry.capability === "chat",
		);

		const completion = await this.#context.models.complete({
			...(chatPolicy === undefined
				? {}
				: {
						modelId: chatPolicy.primary.modelId,
						providerId: chatPolicy.primary.providerId,
					}),
			messages: promptMessages,
			onTextDelta: (delta) => {
				if (controller.signal.aborted || delta.length === 0) return;
				streamedAnyDelta = true;
				sendJson(socket, { delta, turnId, type: "llm.delta" });
				for (const ready of splitter.push(delta)) {
					enqueueSentence(ready);
				}
			},
			signal: controller.signal,
		});

		if (controller.signal.aborted) return;

		if (!streamedAnyDelta && completion.text.trim().length > 0) {
			sendJson(socket, { delta: completion.text, turnId, type: "llm.delta" });
			for (const ready of splitter.push(completion.text)) {
				enqueueSentence(ready);
			}
		}
		for (const trailing of splitter.flush()) {
			enqueueSentence(trailing);
		}

		await synthesisChain;
		if (controller.signal.aborted) return;

		const fullText = completion.text.trim();
		if (fullText.length > 0) {
			socket.state.history.push(
				{ content: userText, role: "user" },
				{ content: fullText, role: "assistant" },
			);
			if (socket.state.history.length > 24) {
				socket.state.history.splice(0, socket.state.history.length - 24);
			}
		}
		sendJson(socket, {
			fullText,
			sentences: sentenceIndex,
			turnId,
			type: "turn.complete",
		});
	}
}
