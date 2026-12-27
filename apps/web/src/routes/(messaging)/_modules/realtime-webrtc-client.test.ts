import { describe, expect, test } from "bun:test";
import type {
	RealtimeSessionTicket,
	RealtimeTokenRefreshOutput,
	RealtimeToolInvokeOutput,
} from "@tsukaima/contracts";
import {
	REALTIME_WEBRTC_INTERACTION_BASE_URL,
	REALTIME_WEBRTC_STUN_URL,
	REALTIME_WEBRTC_TOKEN_REFRESH_MARGIN_MS,
	TsukaimaLiveWebRtcClient,
	type RealtimeFunctionCall,
} from "./realtime-webrtc-client";

const START_MS = 1_700_000_000_000;
const ANSWER_SDP = "v=0\r\nanswer-sdp\r\n";

async function flushMicrotasks(): Promise<void> {
	for (let i = 0; i < 30; i += 1) await Promise.resolve();
}

function createClock() {
	let now = START_MS;
	let nextId = 1;
	const timers = new Map<number, { at: number; delay: number; handler: () => void }>();
	const takeNext = (maxAt: number) => {
		const due = [...timers.entries()]
			.filter(([, timer]) => timer.at <= maxAt)
			.toSorted(([, left], [, right]) => left.at - right.at)[0];
		if (!due) return undefined;
		timers.delete(due[0]);
		return due[1];
	};
	const advance = async (ms: number): Promise<void> => {
		const target = now + ms;
		for (let timer = takeNext(target); timer; timer = takeNext(target)) {
			now = timer.at;
			timer.handler();
			await flushMicrotasks();
		}
		now = target;
		await flushMicrotasks();
	};
	const advanceNext = async (): Promise<void> => {
		const timer = takeNext(Number.POSITIVE_INFINITY);
		if (!timer) throw new Error("No pending timers");
		now = timer.at;
		timer.handler();
		await flushMicrotasks();
	};
	return {
		now: () => now,
		setTimeout: (handler: () => void, delayMs: number): number => {
			const id = nextId++;
			timers.set(id, { at: now + Math.max(0, delayMs), delay: delayMs, handler });
			return id;
		},
		clearTimeout: (handle: number): void => {
			timers.delete(handle);
		},
		advance,
		advanceNext,
		flush: flushMicrotasks,
		pending: () => [...timers.values()].toSorted((left, right) => left.at - right.at),
	};
}

function makeTrack(kind: "audio" | "video", id: string): MediaStreamTrack & { stopped: boolean } {
	const track = {
		kind,
		id,
		stopped: false,
		stop() {
			track.stopped = true;
		},
	};
	return track as unknown as MediaStreamTrack & { stopped: boolean };
}

function makeStream(
	id: string,
	tracks: MediaStreamTrack[] = [],
): MediaStream & { tracks: MediaStreamTrack[] } {
	return { id, tracks } as unknown as MediaStream & { tracks: MediaStreamTrack[] };
}

class FakeEventTarget {
	readonly listeners = new Map<string, Set<(event: unknown) => void>>();
	addEventListener(type: string, listener: (event: unknown) => void): void {
		const set = this.listeners.get(type) ?? new Set();
		this.listeners.set(type, set);
		set.add(listener);
	}
	removeEventListener(type: string, listener: (event: unknown) => void): void {
		this.listeners.get(type)?.delete(listener);
	}
	emit(type: string, event: unknown = {}): void {
		for (const listener of Array.from(this.listeners.get(type) ?? [])) listener(event);
	}
}

class FakeDataChannel extends FakeEventTarget {
	binaryType = "";
	readyState: RTCDataChannelState = "connecting";
	closed = false;
	readonly sent: string[] = [];
	constructor(readonly label: string) {
		super();
	}
	send(data: string): void {
		if (this.readyState !== "open") throw new Error("Data channel is not open");
		this.sent.push(data);
	}
	open(): void {
		this.readyState = "open";
		this.emit("open");
	}
	receive(payload: unknown): void {
		this.emit("message", {
			data: typeof payload === "string" ? payload : JSON.stringify(payload),
		});
	}
	close(): void {
		this.closed = true;
		this.readyState = "closed";
		this.emit("close");
	}
}

class FakeSender {
	readonly replaced: Array<MediaStreamTrack | null> = [];
	async replaceTrack(track: MediaStreamTrack | null): Promise<void> {
		this.replaced.push(track);
	}
}

interface FakeTransceiver {
	readonly kind: string;
	readonly trackOrKind: MediaStreamTrack | string;
	readonly init: unknown;
	readonly sender: FakeSender;
}

class FakePeerConnection extends FakeEventTarget {
	localDescription: { type: string; sdp: string } | null = null;
	remoteDescription: { type: string; sdp: string } | null = null;
	iceGatheringState: RTCIceGatheringState;
	closed = false;
	offers = 0;
	readonly transceivers: FakeTransceiver[] = [];
	readonly dataChannels: FakeDataChannel[] = [];
	constructor(
		readonly config: RTCConfiguration,
		private readonly completeIce: boolean,
		private readonly onAnswer: (pc: FakePeerConnection) => void,
	) {
		super();
		this.iceGatheringState = completeIce ? "complete" : "gathering";
	}
	addTransceiver(
		trackOrKind: MediaStreamTrack | string,
		init?: { direction?: string; streams?: MediaStream[] },
	): FakeTransceiver {
		const kind = typeof trackOrKind === "string" ? trackOrKind : trackOrKind.kind;
		const transceiver: FakeTransceiver = { kind, trackOrKind, init, sender: new FakeSender() };
		this.transceivers.push(transceiver);
		return transceiver;
	}
	createDataChannel(label: string): FakeDataChannel {
		const channel = new FakeDataChannel(label);
		this.dataChannels.push(channel);
		return channel;
	}
	async createOffer() {
		this.offers += 1;
		return { type: "offer", sdp: "v=0\r\nm=audio 9 UDP/TLS/RTP/SAVPF 111\r\n" };
	}
	async setLocalDescription(description: { type: string; sdp: string }) {
		this.localDescription = {
			type: description.type,
			sdp: `${description.sdp}a=candidate:1 1 udp 2122260223 127.0.0.1 50000 typ host\r\n`,
		};
		if (!this.completeIce) this.emit("icecandidate", { candidate: { candidate: "candidate:1" } });
	}
	async setRemoteDescription(description: { type: string; sdp: string }) {
		this.remoteDescription = description;
		this.onAnswer(this);
	}
	close(): void {
		this.closed = true;
	}
}

interface FetchCall {
	readonly url: string;
	readonly init: { body: string; headers: Record<string, string>; method: "POST" };
	readonly at: number;
	readonly localSdp: string | undefined;
}

interface HarnessOptions {
	tokenExpiresInMs?: number;
	refreshToken?: (() => Promise<RealtimeTokenRefreshOutput>) | undefined;
	onFunctionCall?: (call: RealtimeFunctionCall) => Promise<RealtimeToolInvokeOutput>;
	fetch?: (call: FetchCall, index: number) => Promise<Pick<Response, "json" | "ok" | "status">>;
	autoConnect?: boolean;
	completeIce?: boolean;
	enableVideo?: boolean;
	initialVideoTrack?: MediaStreamTrack | null;
}

const okResponse = async () => ({
	ok: true,
	status: 200,
	json: async () => ({ answer_sdp: ANSWER_SDP }),
});
const failResponse = async () => ({ ok: false, status: 503, json: async () => ({}) });

function createHarness(options: HarnessOptions = {}) {
	const clock = createClock();
	const startAt = clock.now();
	const pcs: FakePeerConnection[] = [];
	const fetchCalls: FetchCall[] = [];
	const streams: Array<{ tracks: MediaStreamTrack[]; stream: MediaStream }> = [];
	const micTrack = makeTrack("audio", "mic");
	const micStream = makeStream("mic-stream", [micTrack]);
	const audioElement = { srcObject: null as unknown };
	const ticket = {
		authToken: "token-initial",
		authTokenExpiresAt: new Date(startAt + (options.tokenExpiresInMs ?? 600_000)).toISOString(),
		interactionId: "int_test/interaction",
	} as unknown as RealtimeSessionTicket;
	const autoConnect = options.autoConnect ?? true;
	const createPeerConnection = (config: RTCConfiguration): RTCPeerConnection => {
		const pc = new FakePeerConnection(config, options.completeIce ?? true, (answered) => {
			if (!autoConnect) return;
			const dc = answered.dataChannels[0];
			if (!dc) return;
			dc.open();
			dc.receive({ event_type: "interaction.connected" });
		});
		pcs.push(pc);
		return pc as unknown as RTCPeerConnection;
	};
	const fetchImpl = async (url: string, init: FetchCall["init"]) => {
		const call: FetchCall = {
			url,
			init,
			at: clock.now(),
			localSdp: pcs.at(-1)?.localDescription?.sdp,
		};
		fetchCalls.push(call);
		return options.fetch ? options.fetch(call, fetchCalls.length) : okResponse();
	};
	const client = new TsukaimaLiveWebRtcClient({
		ticket,
		micTrack,
		micStream,
		...(options.enableVideo === undefined ? {} : { enableVideo: options.enableVideo }),
		initialVideoTrack: options.initialVideoTrack,
		audioElement,
		createPeerConnection,
		createMediaStream: (tracks = []) => {
			const stream = makeStream(`remote-${streams.length}`, tracks);
			streams.push({ tracks, stream });
			return stream;
		},
		fetch: fetchImpl,
		setTimeout: clock.setTimeout,
		clearTimeout: clock.clearTimeout,
		now: clock.now,
		onFunctionCall: async (call) =>
			options.onFunctionCall
				? options.onFunctionCall(call)
				: { isError: false, result: { ok: true } },
		refreshToken: options.refreshToken,
	});
	return {
		audioElement,
		client,
		clock,
		fetchCalls,
		micStream,
		micTrack,
		pcs,
		startAt,
		streams,
	};
}

function sentEvents(dc: FakeDataChannel): Array<Record<string, unknown>> {
	return dc.sent.map((raw) => JSON.parse(raw) as Record<string, unknown>);
}

const callEvent = (callId: string, name: string, args: unknown = {}) => ({
	event_type: "function_call",
	call_id: callId,
	name,
	arguments: args,
});

const resultEvent = (callId: string, name: string, result: unknown, isError = false) => ({
	event_type: "function_result",
	call_id: callId,
	name,
	is_error: isError,
	result,
});

async function connected(options: HarnessOptions = {}) {
	const h = createHarness(options);
	await h.client.connect();
	const pc = h.pcs[0];
	const dc = pc?.dataChannels[0];
	if (!pc || !dc) throw new Error("Missing fake connection");
	return { ...h, pc, dc };
}

describe("TsukaimaLiveWebRtcClient signaling", () => {
	test("gathers ICE candidates before POSTing the exact :webrtc request", async () => {
		const h = await connected();
		expect(h.pcs).toHaveLength(1);
		expect(h.pc.config).toEqual({ iceServers: [{ urls: REALTIME_WEBRTC_STUN_URL }] });
		expect(h.pc.transceivers).toHaveLength(2);
		expect(h.pc.transceivers[0]).toMatchObject({
			kind: "audio",
			trackOrKind: h.micTrack,
			init: { direction: "sendrecv", streams: [h.micStream] },
		});
		expect(h.pc.transceivers[1]).toMatchObject({
			kind: "video",
			init: { direction: "sendonly" },
		});
		expect(h.pc.dataChannels.map((channel) => channel.label)).toEqual(["events"]);
		expect(h.pc.offers).toBe(1);
		expect(h.pc.localDescription?.sdp).toContain("a=candidate:");
		expect(h.pc.remoteDescription).toEqual({ type: "answer", sdp: ANSWER_SDP });

		const call = h.fetchCalls[0]!;
		expect(call.url).toBe(
			`${REALTIME_WEBRTC_INTERACTION_BASE_URL}/int_test%2Finteraction:webrtc?auth_token=token-initial`,
		);
		expect(call.url).not.toContain("api-revision");
		expect(call.init.method).toBe("POST");
		expect(Object.keys(call.init.headers)).toEqual(["Content-Type"]);
		expect(JSON.stringify(call.init.headers)).not.toContain("api-revision");
		expect(call.init.headers["Content-Type"]).toBe("application/json");
		expect(call.localSdp).toContain("a=candidate:");
		expect(JSON.parse(call.init.body)).toEqual({ offer_sdp: call.localSdp });
	});

	test("connect waits for the events channel open and interaction.connected", async () => {
		const h = createHarness({ autoConnect: false });
		let resolved = false;
		const connecting = h.client.connect().then(() => {
			resolved = true;
		});
		await h.clock.flush();
		const pc = h.pcs[0]!;
		const dc = pc.dataChannels[0]!;
		expect(h.fetchCalls).toHaveLength(1);
		expect(pc.remoteDescription).toEqual({ type: "answer", sdp: ANSWER_SDP });
		dc.open();
		await h.clock.flush();
		expect(resolved).toBe(false);
		dc.receive({ event_type: "interaction.connected" });
		await connecting;
		expect(resolved).toBe(true);
	});

	test("accepts a gathered candidate when ICE gathering hits its 2 second fallback", async () => {
		const h = createHarness({ completeIce: false });
		const connecting = h.client.connect();
		await h.clock.flush();
		expect(h.fetchCalls).toHaveLength(0);
		await h.clock.advance(1_999);
		expect(h.fetchCalls).toHaveLength(0);
		await h.clock.advance(1);
		await connecting;
		expect(h.fetchCalls).toHaveLength(1);
	});

	test("binds remote audio from streams[0] with a createMediaStream fallback", async () => {
		const h = await connected();
		const grouped = makeStream("remote-grouped");
		const audioTrack = makeTrack("audio", "remote-audio");
		h.pc.emit("track", { track: audioTrack, streams: [grouped] });
		expect(h.audioElement.srcObject).toBe(grouped);
		h.pc.emit("track", { track: makeTrack("video", "remote-video"), streams: [] });
		expect(h.streams).toHaveLength(0);
		expect(h.audioElement.srcObject).toBe(grouped);

		const fallbackTrack = makeTrack("audio", "remote-audio-unpaired");
		h.pc.emit("track", { track: fallbackTrack, streams: [] });
		expect(h.streams).toHaveLength(1);
		expect(h.streams[0]!.tracks).toEqual([fallbackTrack]);
		expect(h.audioElement.srcObject).toBe(h.streams[0]!.stream);
	});
});

describe("TsukaimaLiveWebRtcClient video gate", () => {
	test("uses sender.replaceTrack with zero extra offers", async () => {
		const initial = makeTrack("video", "initial-video");
		const h = await connected({ initialVideoTrack: initial });
		const video = h.pc.transceivers.find((transceiver) => transceiver.kind === "video")!;
		expect(video.sender.replaced).toEqual([initial]);
		await h.client.setVideoTrack(null);
		const fresh = makeTrack("video", "fresh-video");
		await h.client.setVideoTrack(fresh);
		expect(video.sender.replaced).toEqual([initial, null, fresh]);
		expect(h.pc.offers).toBe(1);
		expect(h.pc.transceivers).toHaveLength(2);
	});

	test("applies setVideoTrack called before connect before the first offer", async () => {
		const h = createHarness();
		const early = makeTrack("video", "early-video");
		await h.client.setVideoTrack(early);
		await h.client.connect();
		const video = h.pcs[0]!.transceivers.find((transceiver) => transceiver.kind === "video")!;
		expect(video.sender.replaced).toEqual([early]);
		expect(h.pcs[0]!.offers).toBe(1);
	});
});

describe("TsukaimaLiveWebRtcClient function calls and barge-in", () => {
	test("emits matching function_result for success and pendingConfirmation", async () => {
		const responses: RealtimeToolInvokeOutput[] = [
			{ isError: false, result: { ok: true, data: 7 } },
			{
				isError: false,
				result: {
					ok: false,
					pendingConfirmation: true,
					approvalId: "apr_1",
					status: "awaiting_operator_ui_approval",
				},
			},
		];
		const calls: RealtimeFunctionCall[] = [];
		const h = await connected({
			onFunctionCall: async (call) => {
				calls.push(call);
				return responses.shift()!;
			},
		});
		h.dc.receive(callEvent("call_1", "realtime_device_inspect", { resetZoom: true }));
		h.dc.receive(callEvent("call_2", "realtime_goal_control", '{"action":"start"}'));
		await h.clock.flush();
		expect(calls).toEqual([
			{ arguments: { resetZoom: true }, callId: "call_1", name: "realtime_device_inspect" },
			{ arguments: { action: "start" }, callId: "call_2", name: "realtime_goal_control" },
		]);
		expect(sentEvents(h.dc)).toEqual([
			resultEvent("call_1", "realtime_device_inspect", { ok: true, data: 7 }),
			resultEvent("call_2", "realtime_goal_control", {
				ok: false,
				pendingConfirmation: true,
				approvalId: "apr_1",
				status: "awaiting_operator_ui_approval",
			}),
		]);
	});

	test("closes a thrown function call with an aborted error result", async () => {
		const h = await connected({
			onFunctionCall: () => {
				throw Object.assign(new Error("stale voice"), { code: "STALE_VOICE_BARGE_IN" });
			},
		});
		h.dc.receive(callEvent("call_err", "realtime_device_act"));
		await h.clock.flush();
		expect(sentEvents(h.dc)).toEqual([
			resultEvent(
				"call_err",
				"realtime_device_act",
				{ aborted: true, code: "STALE_VOICE_BARGE_IN", reason: "stale voice" },
				true,
			),
		]);
	});

	test("emits exactly one timeout function_result even if the handler resolves later", async () => {
		let resolveLate!: (value: RealtimeToolInvokeOutput) => void;
		const h = await connected({
			onFunctionCall: () =>
				new Promise<RealtimeToolInvokeOutput>((resolve) => {
					resolveLate = resolve;
				}),
		});
		h.dc.receive(callEvent("call_timeout", "realtime_device_act"));
		await h.clock.flush();
		expect(sentEvents(h.dc)).toHaveLength(0);
		await h.clock.advance(15_000);
		expect(sentEvents(h.dc)).toEqual([
			resultEvent(
				"call_timeout",
				"realtime_device_act",
				{ aborted: true, code: "TOOL_INVOKE_TIMEOUT", reason: "Tool call timed out" },
				true,
			),
		]);
		resolveLate({ isError: false, result: { ok: true } });
		await h.clock.flush();
		expect(sentEvents(h.dc)).toHaveLength(1);
	});

	test("tracks speech epochs and barge-in for call fence hints", async () => {
		let release!: () => void;
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		const h = await connected({
			onFunctionCall: async () => {
				await gate;
				return { isError: false, result: { ok: true } };
			},
		});
		h.client.noteClientSpeech();
		h.client.noteClientSpeech();
		h.dc.receive(callEvent("call_barge", "realtime_device_inspect"));
		expect(h.client.clientSpeechEpochAtCall).toBe(2);
		expect(h.client.clientSpeechEpochNow).toBe(2);
		expect(h.client.clientBargeInDetected).toBe(false);
		h.dc.receive({ event_type: "output.interrupted" });
		expect(h.client.clientSpeechEpochNow).toBe(3);
		expect(h.client.clientBargeInDetected).toBe(true);
		release();
		await h.clock.flush();

		h.dc.receive(callEvent("call_after", "realtime_device_inspect"));
		expect(h.client.clientSpeechEpochAtCall).toBe(3);
		expect(h.client.clientBargeInDetected).toBe(false);
		await h.clock.flush();
	});

	test("advances speech epoch and flags barge-in on user output.transcript.start", async () => {
		let release!: () => void;
		const gate = new Promise<void>((resolve) => {
			release = resolve;
		});
		const h = await connected({
			onFunctionCall: async () => {
				await gate;
				return { isError: false, result: { ok: true } };
			},
		});
		h.dc.receive(callEvent("call_duplex", "realtime_device_inspect"));
		expect(h.client.clientSpeechEpochAtCall).toBe(0);
		expect(h.client.clientSpeechEpochNow).toBe(0);
		expect(h.client.clientBargeInDetected).toBe(false);
		h.dc.receive({ event_type: "output.transcript.start", source: "model" });
		expect(h.client.clientSpeechEpochNow).toBe(0);
		expect(h.client.clientBargeInDetected).toBe(false);
		h.dc.receive({ event_type: "output.transcript.start", source: "user" });
		expect(h.client.clientSpeechEpochNow).toBe(1);
		expect(h.client.clientBargeInDetected).toBe(true);
		release();
		await h.clock.flush();
	});

	test("queues a function_result while reconnecting and flushes it on the new channel", async () => {
		let release!: (value: RealtimeToolInvokeOutput) => void;
		const h = await connected({
			onFunctionCall: () =>
				new Promise<RealtimeToolInvokeOutput>((resolve) => {
					release = resolve;
				}),
		});
		h.dc.receive(callEvent("call_queued", "realtime_device_inspect"));
		await h.clock.flush();
		const detaching = h.client.detach();
		await h.clock.flush();
		release({ isError: false, result: { ok: true } });
		await h.clock.flush();
		expect(sentEvents(h.dc)).toEqual([{ event_type: "interaction.disconnect" }]);
		await h.clock.advance(250);
		await detaching;
		expect(sentEvents(h.pcs[1]!.dataChannels[0]!)).toContainEqual(
			resultEvent("call_queued", "realtime_device_inspect", { ok: true }),
		);
	});
});

describe("TsukaimaLiveWebRtcClient detach and complete", () => {
	test("detach sends interaction.disconnect, keeps the mic alive, and reconnects", async () => {
		const h = await connected();
		const detaching = h.client.detach();
		await h.clock.flush();
		expect(sentEvents(h.dc)).toEqual([{ event_type: "interaction.disconnect" }]);
		expect(h.dc.closed).toBe(true);
		expect(h.pc.closed).toBe(true);
		expect(h.micTrack.stopped).toBe(false);
		await h.clock.advance(250);
		await detaching;
		expect(h.pcs).toHaveLength(2);
		expect(h.fetchCalls).toHaveLength(2);
		expect(h.pcs[1]!.closed).toBe(false);
		expect(h.micTrack.stopped).toBe(false);
		expect(sentEvents(h.dc).some((event) => event.event_type === "interaction.complete")).toBe(
			false,
		);
	});

	test("complete sends interaction.complete, drains final usage, and closes", async () => {
		const h = await connected();
		const completing = h.client.complete();
		await h.clock.flush();
		expect(sentEvents(h.dc)).toEqual([{ event_type: "interaction.complete" }]);
		h.dc.receive({
			event_type: "interaction.completed",
			interaction: { usage: { total_audio_seconds: 42, total_input_tokens: 512 } },
		});
		expect(await completing).toEqual({
			completed: true,
			usage: { total_audio_seconds: 42, total_input_tokens: 512 },
		});
		expect(h.dc.closed).toBe(true);
		expect(h.pc.closed).toBe(true);
		expect(sentEvents(h.dc).some((event) => event.event_type === "interaction.disconnect")).toBe(
			false,
		);
	});

	test("complete drains for 3 seconds before closing with the latest usage", async () => {
		const h = await connected();
		const completing = h.client.complete();
		await h.clock.flush();
		h.dc.receive({ event_type: "status_update", usage: { total_audio_seconds: 5 } });
		let settled = false;
		void completing.then(() => {
			settled = true;
		});
		await h.clock.advance(2_999);
		expect(settled).toBe(false);
		await h.clock.advance(1);
		expect(await completing).toEqual({ completed: false, usage: { total_audio_seconds: 5 } });
		expect(h.dc.closed).toBe(true);
		expect(h.pc.closed).toBe(true);
	});
});

describe("TsukaimaLiveWebRtcClient reconnection", () => {
	test("requires_reconnection reconnects with 250/750/1500 ms backoff", async () => {
		const h = await connected({
			fetch: async (_call, index) => (index === 1 || index >= 4 ? okResponse() : failResponse()),
		});
		h.dc.receive({ event_type: "interaction.requires_reconnection" });
		await h.clock.flush();
		expect(sentEvents(h.dc)).toEqual([{ event_type: "interaction.disconnect" }]);
		await h.clock.advance(249);
		expect(h.pcs).toHaveLength(1);
		await h.clock.advance(1);
		expect(h.fetchCalls).toHaveLength(2);
		expect(h.pcs[1]!.closed).toBe(true);
		await h.clock.advance(750);
		expect(h.fetchCalls).toHaveLength(3);
		expect(h.pcs[2]!.closed).toBe(true);
		await h.clock.advance(1_500);
		expect(h.fetchCalls).toHaveLength(4);
		expect(h.pcs).toHaveLength(4);
		expect(h.pcs[3]!.closed).toBe(false);
		expect(h.fetchCalls.map((call) => call.at - h.startAt)).toEqual([0, 250, 1_000, 2_500]);
	});

	test("caps reconnect attempts at 15 seconds total", async () => {
		const h = await connected({
			fetch: async (_call, index) => (index === 1 ? okResponse() : failResponse()),
		});
		let settled = false;
		let rejected: unknown;
		void h.client.detach().then(
			() => {
				settled = true;
			},
			(error) => {
				settled = true;
				rejected = error;
			},
		);
		await h.clock.flush();
		for (let i = 0; i < 100; i += 1) {
			if (settled || h.clock.pending().length === 0) break;
			await h.clock.advanceNext();
		}
		expect(settled).toBe(true);
		expect(rejected).toBeInstanceOf(Error);
		expect(h.clock.now() - h.startAt).toBeLessThanOrEqual(15_000);
		expect(h.fetchCalls.length).toBeGreaterThanOrEqual(3);
	});
});

describe("TsukaimaLiveWebRtcClient token refresh", () => {
	test("pre-refreshes a token with less than 180 seconds remaining before signaling", async () => {
		let refreshCalls = 0;
		const h = createHarness({
			tokenExpiresInMs: 60_000,
			refreshToken: async () => {
				refreshCalls += 1;
				return {
					authToken: "token-refreshed",
					authTokenExpiresAt: new Date(h.clock.now() + 3_600_000).toISOString(),
				};
			},
		});
		await h.client.connect();
		expect(refreshCalls).toBe(1);
		expect(h.fetchCalls[0]!.url).toContain("auth_token=token-refreshed");
		expect(h.fetchCalls[0]!.url).not.toContain("token-initial");
	});

	test("schedules an active token refresh and reconnects with the refreshed token", async () => {
		let refreshCalls = 0;
		const h = createHarness({
			tokenExpiresInMs: 600_000,
			refreshToken: async () => {
				refreshCalls += 1;
				return {
					authToken: "token-renewed",
					authTokenExpiresAt: new Date(h.clock.now() + 3_600_000).toISOString(),
				};
			},
		});
		await h.client.connect();
		const delay = 600_000 - REALTIME_WEBRTC_TOKEN_REFRESH_MARGIN_MS;
		expect(refreshCalls).toBe(0);
		expect(h.fetchCalls[0]!.url).toContain("auth_token=token-initial");
		expect(h.clock.pending().some((timer) => timer.delay === delay)).toBe(true);
		await h.clock.advance(delay - 1);
		expect(refreshCalls).toBe(0);
		await h.clock.advance(1);
		expect(refreshCalls).toBe(1);
		const detaching = h.client.detach();
		await h.clock.flush();
		await h.clock.advance(250);
		await detaching;
		expect(h.fetchCalls).toHaveLength(2);
		expect(h.fetchCalls[1]!.url).toContain("auth_token=token-renewed");
	});

	test("rejects an expiring token when no refresh function is injected", async () => {
		const h = createHarness({ tokenExpiresInMs: 100_000 });
		await expect(h.client.connect()).rejects.toThrow("REALTIME_AUTH_TOKEN_EXPIRED");
		expect(h.fetchCalls).toHaveLength(0);
	});

	test("skips adding a sendonly video transceiver in voice-only mode (enableVideo: false)", async () => {
		const h = await connected({ enableVideo: false });
		expect(h.pc.transceivers).toHaveLength(1);
		expect(h.pc.transceivers[0]?.kind).toBe("audio");
		await expect(
			h.client.setVideoTrack(makeTrack("video", "unused-video")),
		).resolves.toBeUndefined();
	});
});
