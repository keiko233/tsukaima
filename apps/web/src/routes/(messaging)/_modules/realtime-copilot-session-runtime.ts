import {
	realtimeToolCallSchema,
	type RealtimeSessionTicket,
	type RealtimeToolInvokeInput,
	type RealtimeToolInvokeOutput,
} from "@tsukaima/contracts";
import { client } from "@/lib/api";
import {
	decodeRealtimeBase64,
	parseRealtimeZoomHint,
	sendRealtimeBeacon,
	type RealtimeBeaconTarget,
	type RealtimeZoomHint,
} from "./realtime-copilot-logic";
import {
	type CompositorCanvasLike,
	COMPOSITOR_HEIGHT,
	COMPOSITOR_WIDTH,
	RealtimeVideoCompositor,
} from "./realtime-video-compositor";
import { TsukaimaLiveWebRtcClient, type RealtimeFunctionCall } from "./realtime-webrtc-client";

export type RealtimeFrameMime = "image/jpeg" | "image/png" | "image/webp";

export interface LiveRealtimeSession {
	readonly audio: HTMLAudioElement;
	readonly canvas: HTMLCanvasElement;
	readonly client: TsukaimaLiveWebRtcClient;
	readonly micStream: MediaStream;
	readonly realtimeSessionId: string;
	readonly ws: WebSocket;
	closed: boolean;
	compositor: RealtimeVideoCompositor | null;
	pendingZoom: RealtimeZoomHint | null;
	privacyBlocked: boolean;
	rtcReady: boolean;
	teardownToken: string | null;
	videoAttached: boolean;
	videoEpoch: number;
	videoQueue: Promise<void>;
	wsReady: boolean;
}

export function prepareLiveCanvas(canvas: HTMLCanvasElement | null): HTMLCanvasElement {
	const element = canvas ?? document.createElement("canvas");
	element.width = COMPOSITOR_WIDTH;
	element.height = COMPOSITOR_HEIGHT;
	return element;
}

export function createLiveRealtimeSession(input: {
	readonly audio: HTMLAudioElement;
	readonly canvas: HTMLCanvasElement;
	readonly client: TsukaimaLiveWebRtcClient;
	readonly micStream: MediaStream;
	readonly ticket: RealtimeSessionTicket;
	readonly ws: WebSocket;
}): LiveRealtimeSession {
	return {
		audio: input.audio,
		canvas: input.canvas,
		client: input.client,
		closed: false,
		compositor: null,
		micStream: input.micStream,
		pendingZoom: null,
		privacyBlocked: false,
		realtimeSessionId: input.ticket.realtimeSessionId,
		rtcReady: false,
		teardownToken: input.ticket.teardownToken,
		videoAttached: false,
		videoEpoch: 0,
		videoQueue: Promise.resolve(),
		ws: input.ws,
		wsReady: false,
	};
}

export function stopMediaStream(stream: MediaStream | null | undefined): void {
	if (!stream) return;
	for (const track of stream.getTracks()) {
		try {
			track.stop();
		} catch {}
	}
}

export function sendWsJson(ws: WebSocket, payload: Record<string, unknown>): void {
	if (ws.readyState !== WebSocket.OPEN) return;
	try {
		ws.send(JSON.stringify(payload));
	} catch {}
}

function beaconTarget(): RealtimeBeaconTarget | undefined {
	if (typeof navigator === "undefined" || typeof navigator.sendBeacon !== "function") {
		return undefined;
	}
	return {
		sendBeacon: (url, data) => navigator.sendBeacon(url, data),
	};
}

export function stopSessionByBeacon(realtimeSessionId: string, teardownToken: string): void {
	const sent = sendRealtimeBeacon(beaconTarget(), { realtimeSessionId, teardownToken });
	if (sent) return;
	void client.admin.realtime.stopSession({ realtimeSessionId }).catch(() => {});
}

function frameMimeOf(value: unknown): RealtimeFrameMime {
	if (value === "image/png" || value === "image/webp") return value;
	return "image/jpeg";
}

function applyZoomHint(compositor: RealtimeVideoCompositor, hint: RealtimeZoomHint): void {
	if ("reset" in hint) compositor.resetZoom();
	else compositor.zoomTo(hint.roi);
}

function applyToolZoom(live: LiveRealtimeSession, result: Record<string, unknown>): void {
	const hint = parseRealtimeZoomHint(result);
	if (hint === null) return;
	if (live.compositor === null) {
		live.pendingZoom = hint;
		return;
	}
	applyZoomHint(live.compositor, hint);
}

function createCompositorForLive(
	live: LiveRealtimeSession,
	mime: RealtimeFrameMime,
): RealtimeVideoCompositor {
	return new RealtimeVideoCompositor({
		canvas: live.canvas as unknown as CompositorCanvasLike,
		captureStream: (canvas, fps) => {
			const element = canvas as HTMLCanvasElement;
			return typeof element.captureStream === "function" ? element.captureStream(fps) : null;
		},
		decodeImage: async (bytes) => {
			if (bytes.byteLength === 0 || typeof createImageBitmap !== "function") return null;
			const copy = new Uint8Array(bytes.byteLength);
			copy.set(bytes);
			try {
				return await createImageBitmap(new Blob([copy.buffer], { type: mime }));
			} catch {
				return null;
			}
		},
		overlayMode: "som_grid_and_hud",
	});
}

export function enqueueFrame(
	live: LiveRealtimeSession,
	event: Record<string, unknown>,
	onVisible: () => void,
): void {
	const imageBase64 = typeof event.imageBase64 === "string" ? event.imageBase64 : "";
	if (imageBase64.length === 0) return;
	const bytes = decodeRealtimeBase64(imageBase64);
	if (bytes === null || bytes.byteLength === 0) return;
	const mime = frameMimeOf(event.imageMime);
	const epoch = live.videoEpoch;
	live.videoQueue = live.videoQueue
		.then(async () => {
			if (live.closed || live.videoEpoch !== epoch) return;
			if (live.compositor === null) {
				live.compositor = createCompositorForLive(live, mime);
				if (live.pendingZoom !== null) {
					applyZoomHint(live.compositor, live.pendingZoom);
					live.pendingZoom = null;
				}
			}
			const presented = await live.compositor.presentFrame({ bytes });
			if (!presented || live.closed || live.videoEpoch !== epoch || live.compositor === null) {
				return;
			}
			if (!live.videoAttached) {
				const track = live.compositor.getVideoTrack();
				if (track !== null) {
					await live.client.setVideoTrack(track as unknown as MediaStreamTrack);
					if (live.closed || live.videoEpoch !== epoch) return;
					live.videoAttached = true;
				}
			}
			if (live.privacyBlocked) {
				live.privacyBlocked = false;
				onVisible();
			}
		})
		.catch(() => {});
}

export function enqueuePrivacyBlock(live: LiveRealtimeSession, onBlocked: () => void): void {
	live.videoEpoch += 1;
	live.privacyBlocked = true;
	onBlocked();
	live.videoQueue = live.videoQueue
		.then(async () => {
			if (live.closed) return;
			const compositor = live.compositor;
			live.compositor = null;
			live.videoAttached = false;
			if (compositor !== null) {
				try {
					compositor.blank();
					compositor.dispose();
				} catch {}
			}
			try {
				await live.client.setVideoTrack(null);
			} catch {}
		})
		.catch(() => {});
}

export async function invokeRealtimeFunction(
	live: LiveRealtimeSession,
	call: RealtimeFunctionCall,
): Promise<RealtimeToolInvokeOutput> {
	if (live.closed) {
		return {
			isError: true,
			result: { aborted: true, code: "SESSION_CLOSED", reason: "session_closed" },
		};
	}
	const parsed = realtimeToolCallSchema.safeParse({
		arguments: call.arguments,
		toolName: call.name,
	});
	if (!parsed.success) {
		return {
			isError: true,
			result: {
				aborted: true,
				code: "INVALID_TOOL_CALL",
				reason: "invalid_realtime_tool_call",
			},
		};
	}
	const referenceFrameSeq =
		typeof call.arguments.referenceFrameSeq === "number"
			? call.arguments.referenceFrameSeq
			: undefined;
	const input: RealtimeToolInvokeInput = {
		call: parsed.data,
		fence: {
			callId: call.callId,
			clientBargeInDetected: live.client.clientBargeInDetected,
			clientSpeechEpochAtCall: live.client.clientSpeechEpochAtCall,
			clientSpeechEpochNow: live.client.clientSpeechEpochNow,
			...(referenceFrameSeq === undefined ? {} : { referenceFrameSeq }),
		},
		realtimeSessionId: live.realtimeSessionId,
	};
	const output = await client.admin.realtime.invokeTool(input);
	applyToolZoom(live, output.result);
	return output;
}

/** Tears down WebSocket, WebRTC, compositor, audio, and microphone; sends the unload beacon. */
export function teardownLiveSessionResources(live: LiveRealtimeSession, beacon: boolean): boolean {
	if (live.closed) return false;
	live.closed = true;
	const teardownToken = live.teardownToken;
	live.teardownToken = null;
	if (beacon && teardownToken !== null) {
		stopSessionByBeacon(live.realtimeSessionId, teardownToken);
	}
	try {
		live.ws.close(1000, "teardown");
	} catch {}
	const compositor = live.compositor;
	live.compositor = null;
	live.videoAttached = false;
	if (compositor !== null) {
		try {
			compositor.blank();
			compositor.dispose();
		} catch {}
	}
	void live.client.complete().catch(() => {});
	try {
		live.audio.pause();
		live.audio.srcObject = null;
	} catch {}
	stopMediaStream(live.micStream);
	return true;
}
