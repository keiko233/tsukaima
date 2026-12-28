import { describe, expect, test } from "bun:test";
import type {
	PluginLiveOpenServerWebSocketRequest,
	PluginLiveServerSocketCloseEvent,
	PluginLiveServerSocketData,
	PluginLiveServerWebSocket,
} from "@tsukaima/sdk";
import {
	REALTIME_WS_AUDIO_CHUNK_BYTES,
	REALTIME_WS_COMPLETE_DRAIN_MS,
	REALTIME_WS_TICK_INTERVAL_MS,
	RealtimeWsBridge,
	type RealtimeWsBridgeOptions,
	type RealtimeWsBridgeScheduler,
	type RealtimeWsFunctionCall,
	type RealtimeWsOutputAudioChunk,
	type RealtimeWsOutputInterrupted,
} from "../src/services/realtime/realtime-ws-bridge.ts";

type Dict = Record<string, unknown>;

interface FakeSocket extends PluginLiveServerWebSocket {
	readonly closeCalls: { readonly code: number | undefined; readonly reason: string | undefined }[];
	readonly sent: PluginLiveServerSocketData[];
	emitClose(code: number, reason: string): void;
	emitError(error: Error): void;
	emitMessage(payload: unknown): void;
}

interface FakeBridgeScheduler {
	readonly intervals: Map<number, { callback: () => void; intervalMs: number }>;
	readonly scheduler: RealtimeWsBridgeScheduler;
	readonly timeouts: Map<number, { callback: () => void; delayMs: number }>;
	tick(): void;
	runTimeouts(): void;
}

function fakeScheduler(): FakeBridgeScheduler {
	const intervals = new Map<number, { callback: () => void; intervalMs: number }>();
	const timeouts = new Map<number, { callback: () => void; delayMs: number }>();
	let nextId = 0;
	const scheduler: RealtimeWsBridgeScheduler = {
		clearInterval(handle) {
			intervals.delete(handle as number);
		},
		clearTimeout(handle) {
			timeouts.delete(handle as number);
		},
		setInterval(callback, intervalMs) {
			nextId += 1;
			intervals.set(nextId, { callback, intervalMs });
			return nextId;
		},
		setTimeout(callback, delayMs) {
			nextId += 1;
			timeouts.set(nextId, { callback, delayMs });
			return nextId;
		},
	};
	return {
		intervals,
		runTimeouts() {
			for (const handle of timeouts.keys()) {
				const entry = timeouts.get(handle);
				if (entry === undefined) continue;
				timeouts.delete(handle);
				entry.callback();
			}
		},
		scheduler,
		tick() {
			for (const entry of intervals.values()) entry.callback();
		},
		timeouts,
	};
}

function fakeSocket(request: PluginLiveOpenServerWebSocketRequest): FakeSocket {
	const closeCalls: { readonly code: number | undefined; readonly reason: string | undefined }[] =
		[];
	const sent: PluginLiveServerSocketData[] = [];
	const socket: FakeSocket = {
		closeCalls,
		sent,
		close(code, reason) {
			closeCalls.push({ code, reason });
		},
		emitClose(code, reason) {
			request.onClose?.({ code, reason } satisfies PluginLiveServerSocketCloseEvent);
		},
		emitError(error) {
			request.onError?.(error);
		},
		emitMessage(payload) {
			request.onMessage(JSON.stringify(payload));
		},
		send(data) {
			sent.push(data);
		},
	};
	return socket;
}

function sentJson(socket: FakeSocket): Dict[] {
	return socket.sent.map((data) => JSON.parse(String(data)) as Dict);
}

function decodeBase64(value: unknown): Buffer {
	if (typeof value !== "string") throw new Error("expected base64 string");
	return Buffer.from(value, "base64");
}

async function flushMicrotasks(): Promise<void> {
	for (let index = 0; index < 8; index += 1) await Promise.resolve();
}

function fixture(
	options: Partial<Omit<RealtimeWsBridgeOptions, "broker">> & {
		readonly openError?: Error | undefined;
	} = {},
) {
	const sched = fakeScheduler();
	const openRequests: PluginLiveOpenServerWebSocketRequest[] = [];
	const sockets: FakeSocket[] = [];
	const { openError, ...bridgeOptions } = options;
	const broker: Pick<RealtimeWsBridgeOptions["broker"], "openLiveServerWebSocket"> = {
		async openLiveServerWebSocket(request) {
			openRequests.push(request);
			if (openError !== undefined) throw openError;
			const socket = fakeSocket(request);
			sockets.push(socket);
			return socket;
		},
	};
	const bridge = new RealtimeWsBridge({
		broker,
		interactionId: "interaction-synthetic",
		modelId: "gemini-live-duplex-1",
		providerId: "provider-a",
		scheduler: sched.scheduler,
		...bridgeOptions,
	});
	return { bridge, openRequests, sched, sockets };
}

async function connectBridge(
	bridge: RealtimeWsBridge,
	sockets: readonly FakeSocket[],
): Promise<FakeSocket> {
	const connecting = bridge.connect();
	await flushMicrotasks();
	const socket = sockets[0];
	if (socket === undefined) throw new Error("socket was not opened");
	socket.emitMessage({ event_type: "interaction.connected" });
	await connecting;
	return socket;
}

describe("RealtimeWsBridge", () => {
	test("waits for interaction.connected before starting the 100ms PCM muxer and 1 FPS video feed", async () => {
		const { bridge, openRequests, sched, sockets } = fixture();
		const connecting = bridge.connect();
		await flushMicrotasks();
		expect(openRequests).toHaveLength(1);
		expect(openRequests[0]).toMatchObject({
			interactionId: "interaction-synthetic",
			providerId: "provider-a",
		});
		const socket = sockets[0]!;
		expect(sentJson(socket)).toEqual([
			{ event_type: "interaction.connect", id: "interaction-synthetic" },
		]);
		expect(bridge.connected).toBe(false);
		expect(sched.intervals.size).toBe(0);

		bridge.pushClientAudio(new Uint8Array(4_000).fill(0x11));
		bridge.pushVideoFrame({ data: new Uint8Array([1, 2, 3]) });
		expect(socket.sent).toHaveLength(1);

		socket.emitMessage({ event_type: "interaction.connected" });
		await connecting;
		expect(bridge.connected).toBe(true);
		expect([...sched.intervals.values()][0]?.intervalMs).toBe(REALTIME_WS_TICK_INTERVAL_MS);

		sched.tick();
		let events = sentJson(socket);
		expect(events[1]?.event_type).toBe("input.audio.append");
		const firstChunk = decodeBase64(events[1]?.data);
		expect(firstChunk).toHaveLength(REALTIME_WS_AUDIO_CHUNK_BYTES);
		expect(firstChunk.every((byte) => byte === 0x11)).toBe(true);
		expect(bridge.queuedAudioBytes).toBe(800);

		sched.tick();
		events = sentJson(socket);
		const secondChunk = decodeBase64(events[2]?.data);
		expect(secondChunk).toHaveLength(REALTIME_WS_AUDIO_CHUNK_BYTES);
		expect(secondChunk.subarray(0, 800).every((byte) => byte === 0x11)).toBe(true);
		expect(secondChunk.subarray(800).every((byte) => byte === 0)).toBe(true);

		for (let index = 0; index < 8; index += 1) sched.tick();
		events = sentJson(socket);
		expect(events.filter((event) => event.event_type === "input.audio.append")).toHaveLength(10);
		expect(events.some((event) => event.event_type === "input.audio.stop")).toBe(false);
		const videoEvents = events.filter((event) => event.event_type === "input.video.append");
		expect(videoEvents).toEqual([
			{
				event_type: "input.video.append",
				data: Buffer.from([1, 2, 3]).toString("base64"),
				mime_type: "image/jpeg",
				stream_id: "screen",
			},
		]);

		bridge.clearVideoFrame();
		for (let index = 0; index < 10; index += 1) sched.tick();
		events = sentJson(socket);
		expect(events.filter((event) => event.event_type === "input.video.append")).toHaveLength(1);
	});

	test("lazily initializes 24 kHz output audio and applies model-aware interruption semantics", async () => {
		const duplexChunks: RealtimeWsOutputAudioChunk[] = [];
		const duplexInterrupts: RealtimeWsOutputInterrupted[] = [];
		const duplex = fixture({
			onOutputAudio: (chunk) => duplexChunks.push(chunk),
			onOutputInterrupted: (info) => duplexInterrupts.push(info),
		});
		const duplexSocket = await connectBridge(duplex.bridge, duplex.sockets);
		expect(duplex.bridge.outputAudioState).toEqual({
			bufferedBytes: 0,
			format: "s16le",
			initialized: false,
			sampleRateHz: 24_000,
		});

		const eightKilobytes = Buffer.alloc(8_000, 0x22).toString("base64");
		duplexSocket.emitMessage({ event_type: "output.audio.append", data: eightKilobytes });
		expect(duplexChunks).toHaveLength(1);
		expect(duplexChunks[0]).toMatchObject({
			bufferedBytes: 8_000,
			byteLength: 8_000,
			data: eightKilobytes,
			droppedBytes: 0,
			format: "s16le",
			initializedNow: true,
			sampleRateHz: 24_000,
		});
		expect(duplex.bridge.outputAudioState.initialized).toBe(true);

		duplexSocket.emitMessage({ event_type: "output.audio.append", data: eightKilobytes });
		expect(duplexChunks[1]).toMatchObject({
			bufferedBytes: 12_000,
			byteLength: 8_000,
			droppedBytes: 4_000,
			initializedNow: false,
		});
		duplexSocket.emitMessage({ event_type: "output.interrupted" });
		expect(duplexInterrupts).toHaveLength(0);
		expect(duplex.bridge.outputAudioState.bufferedBytes).toBe(12_000);

		const liveChunks: RealtimeWsOutputAudioChunk[] = [];
		const liveInterrupts: RealtimeWsOutputInterrupted[] = [];
		const live = fixture({
			modelId: "gemini-live-1",
			onOutputAudio: (chunk) => liveChunks.push(chunk),
			onOutputInterrupted: (info) => liveInterrupts.push(info),
		});
		const liveSocket = await connectBridge(live.bridge, live.sockets);
		liveSocket.emitMessage({ event_type: "output.audio.append", data: eightKilobytes });
		liveSocket.emitMessage({ event_type: "output.audio.append", data: eightKilobytes });
		expect(live.bridge.outputAudioState.bufferedBytes).toBe(16_000);
		liveSocket.emitMessage({ event_type: "output.interrupted" });
		expect(liveInterrupts).toEqual([{ flushedBytes: 16_000, modelId: "gemini-live-1" }]);
		expect(live.bridge.outputAudioState.bufferedBytes).toBe(0);
	});

	test("forwards function_call to the handler and always emits a matching function_result", async () => {
		const received: RealtimeWsFunctionCall[] = [];
		let mode: "ok" | "throw" | "plain" = "ok";
		const setup = fixture({
			onFunctionCall: async (call) => {
				received.push(call);
				if (mode === "throw") {
					throw Object.assign(new Error("upstream failed"), { code: "TOOL_UPSTREAM" });
				}
				if (mode === "plain") return { inspected: true };
				return { isError: false, result: { callId: call.callId, ok: true } };
			},
		});
		const socket = await connectBridge(setup.bridge, setup.sockets);
		socket.emitMessage({
			event_type: "function_call",
			call_id: "call-1",
			name: "realtime_device_inspect",
			arguments: JSON.stringify({ resetZoom: true }),
		});
		await flushMicrotasks();
		expect(received).toEqual([
			{
				arguments: { resetZoom: true },
				callId: "call-1",
				name: "realtime_device_inspect",
			},
		]);
		expect(sentJson(socket).at(-1)).toEqual({
			event_type: "function_result",
			call_id: "call-1",
			name: "realtime_device_inspect",
			is_error: false,
			result: { callId: "call-1", ok: true },
		});

		mode = "throw";
		socket.emitMessage({
			event_type: "function_call",
			call_id: "call-2",
			name: "realtime_device_act",
			arguments: { steps: [] },
		});
		await flushMicrotasks();
		expect(sentJson(socket).at(-1)).toEqual({
			event_type: "function_result",
			call_id: "call-2",
			name: "realtime_device_act",
			is_error: true,
			result: { aborted: true, code: "TOOL_UPSTREAM", reason: "upstream failed" },
		});

		mode = "plain";
		socket.emitMessage({
			event_type: "function_call",
			call_id: "call-3",
			name: "realtime_goal_control",
			arguments: {},
		});
		await flushMicrotasks();
		expect(sentJson(socket).at(-1)).toEqual({
			event_type: "function_result",
			call_id: "call-3",
			name: "realtime_goal_control",
			is_error: false,
			result: { inspected: true },
		});

		const noHandler = fixture();
		const noHandlerSocket = await connectBridge(noHandler.bridge, noHandler.sockets);
		noHandlerSocket.emitMessage({
			event_type: "function_call",
			call_id: "call-4",
			name: "realtime_device_inspect",
			arguments: {},
		});
		await flushMicrotasks();
		expect(sentJson(noHandlerSocket).at(-1)).toMatchObject({
			event_type: "function_result",
			call_id: "call-4",
			name: "realtime_device_inspect",
			is_error: true,
		});
	});

	test("detach sends interaction.disconnect without complete and is idempotent", async () => {
		const setup = fixture();
		const socket = await connectBridge(setup.bridge, setup.sockets);
		expect(setup.sched.intervals.size).toBe(1);
		await setup.bridge.detach();
		expect(sentJson(socket).at(-1)).toEqual({ event_type: "interaction.disconnect" });
		expect(setup.sched.intervals.size).toBe(0);
		expect(socket.closeCalls).toHaveLength(1);
		expect(setup.bridge.closed).toBe(true);
		const sentCount = socket.sent.length;
		setup.sched.tick();
		expect(socket.sent).toHaveLength(sentCount);
		await setup.bridge.detach();
		expect(socket.closeCalls).toHaveLength(1);
	});

	test("complete drains interaction.completed and forwards final usage", async () => {
		const recorded: unknown[] = [];
		const setup = fixture({
			usageTracker: {
				recordEvent(event) {
					recorded.push(event);
				},
			},
		});
		const socket = await connectBridge(setup.bridge, setup.sockets);
		const completing = setup.bridge.complete();
		await flushMicrotasks();
		expect(sentJson(socket).at(-1)).toEqual({ event_type: "interaction.complete" });
		expect(setup.sched.intervals.size).toBe(0);
		expect(setup.sched.timeouts.size).toBe(1);
		let resolved = false;
		void completing.then(() => {
			resolved = true;
		});
		await flushMicrotasks();
		expect(resolved).toBe(false);

		socket.emitMessage({
			event_type: "interaction.completed",
			usage: { total_audio_seconds: 12 },
		});
		await expect(completing).resolves.toEqual({ cancelled: false, completed: true });
		expect(setup.sched.timeouts.size).toBe(0);
		expect(socket.closeCalls).toHaveLength(1);
		expect(sentJson(socket).some((event) => event.event_type === "interaction.cancel")).toBe(false);
		const types = recorded.map((event) => (event as Dict).event_type);
		expect(types).toContain("interaction.connected");
		expect(types).toContain("interaction.completed");
	});

	test("complete falls back to interaction.cancel after the 3s drain timeout", async () => {
		const setup = fixture();
		const socket = await connectBridge(setup.bridge, setup.sockets);
		const completing = setup.bridge.complete();
		await flushMicrotasks();
		expect(sentJson(socket).at(-1)).toEqual({ event_type: "interaction.complete" });
		expect(setup.sched.timeouts.size).toBe(1);
		const timeout = [...setup.sched.timeouts.values()][0];
		expect(timeout?.delayMs).toBe(REALTIME_WS_COMPLETE_DRAIN_MS);
		timeout?.callback();
		await expect(completing).resolves.toEqual({ cancelled: true, completed: false });
		expect(sentJson(socket).at(-1)).toEqual({ event_type: "interaction.cancel" });
		expect(socket.closeCalls).toHaveLength(1);
		await expect(setup.bridge.complete()).resolves.toEqual({
			cancelled: true,
			completed: false,
		});
		expect(
			sentJson(socket).filter((event) => event.event_type === "interaction.complete"),
		).toHaveLength(1);
	});

	test("rejects connect on early close and reports unexpected post-connect closes", async () => {
		const early = fixture();
		const connecting = early.bridge.connect();
		await flushMicrotasks();
		early.sockets[0]?.emitClose(1006, "gone");
		await expect(connecting).rejects.toThrow("REALTIME_WS_CLOSED");
		expect(early.bridge.closed).toBe(true);
		expect(early.sched.intervals.size).toBe(0);

		const closes: PluginLiveServerSocketCloseEvent[] = [];
		const postConnect = fixture({
			onClose: (event) => closes.push(event),
		});
		const socket = await connectBridge(postConnect.bridge, postConnect.sockets);
		socket.emitClose(1011, "upstream-lost");
		expect(closes).toEqual([{ code: 1011, reason: "upstream-lost" }]);
		expect(postConnect.sched.intervals.size).toBe(0);
		expect(postConnect.bridge.closed).toBe(true);
	});

	test("suppresses duplicate static video frames until videoHeartbeatMs elapses", async () => {
		let nowMs = 1_000;
		const setup = fixture({
			now: () => nowMs,
			suppressDuplicateVideoFrames: true,
			videoHeartbeatMs: 5_000,
		});
		const socket = await connectBridge(setup.bridge, setup.sockets);

		setup.bridge.pushVideoFrame({ data: new Uint8Array([9, 8, 7, 6]) });
		expect(setup.bridge.flushVideoFrameNow()).toBe(true);
		expect(
			sentJson(socket).filter((event) => event.event_type === "input.video.append"),
		).toHaveLength(1);

		nowMs += 4_000;
		for (let i = 0; i < 10; i += 1) setup.sched.tick();
		expect(
			sentJson(socket).filter((event) => event.event_type === "input.video.append"),
		).toHaveLength(1);

		nowMs += 1_000;
		for (let i = 0; i < 10; i += 1) setup.sched.tick();
		expect(
			sentJson(socket).filter((event) => event.event_type === "input.video.append"),
		).toHaveLength(2);
		await setup.bridge.detach();
	});
});
