import { describe, expect, test } from "bun:test";
import type { ServerWebSocket } from "bun";
import {
	DeviceBinaryFrameKind,
	FastInputAction,
	decodeFastInputPayload,
	decodeTskbFrame,
	encodeFastInputPayload,
	encodeTskbFrame,
	isTskbFrame,
	packFastInputFlags,
	packImageFlags,
	packVideoFlags,
	unpackFastInputFlags,
	unpackStreamSlot,
	unpackVideoFlags,
	type DeviceConsoleServerMessage,
	type DeviceHostEnvelope,
	type DeviceTargetDescriptor,
} from "@tsukaima/contracts";
import {
	createPluginContext,
	LocalIngressBridge,
	type PluginContext,
	type PluginIngressPrincipal,
	type PluginIngressSocket,
} from "@tsukaima/sdk";
import {
	DeviceFrameHub,
	DeviceGatewayService,
	DeviceStreamRelayHub,
	LiveConsoleIngressController,
	deviceControlManifest,
	parseDeviceControlConfig,
	type StreamSubscriber,
} from "./index.ts";

interface TestSocketData {
	adapter?: PluginIngressSocket<unknown>;
	readonly principal: PluginIngressPrincipal;
	readonly subpath: `/${string}`;
}

interface BinaryTestHarness {
	readonly baseUrl: string;
	readonly cleanup: () => Promise<void>;
	readonly consoleEndpoint: string;
	readonly consoleIngress: LiveConsoleIngressController;
	readonly context: PluginContext;
	readonly frameHub: DeviceFrameHub;
	readonly gateway: DeviceGatewayService;
	readonly nodeEndpoint: string;
	readonly streamRelay: DeviceStreamRelayHub;
}

async function waitFor(predicate: () => boolean, timeoutMs = 2_500): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (!predicate()) {
		if (Date.now() >= deadline) {
			throw new Error("Timed out waiting for condition");
		}
		await Bun.sleep(10);
	}
}

async function openWs(url: string, headers?: Record<string, string>): Promise<WebSocket> {
	const ws = new WebSocket(url, headers === undefined ? undefined : { headers });
	ws.binaryType = "arraybuffer";
	await new Promise<void>((resolve, reject) => {
		const timer = setTimeout(() => reject(new Error(`WS open timeout: ${url}`)), 2_500);
		ws.addEventListener(
			"open",
			() => {
				clearTimeout(timer);
				resolve();
			},
			{ once: true },
		);
		ws.addEventListener(
			"error",
			() => {
				clearTimeout(timer);
				reject(new Error(`WS open error: ${url}`));
			},
			{ once: true },
		);
	});
	return ws;
}

async function createBinaryHarness(): Promise<BinaryTestHarness> {
	const pluginId = "device-control";
	let baseUrl = "http://127.0.0.1:0";

	const ingress = new LocalIngressBridge({
		baseUrl: () => baseUrl,
		grantedPermissions: deviceControlManifest.permissions,
		pluginId,
	});

	const hostServer = Bun.serve<TestSocketData>({
		fetch(request, server) {
			const url = new URL(request.url);
			const wsPrefix = `/ws/plugins/${pluginId}`;
			if (!url.pathname.startsWith(wsPrefix)) {
				return new Response("Not found", { status: 404 });
			}
			const subpath = (url.pathname.slice(wsPrefix.length) || "/") as `/${string}`;
			const route = ingress.matchWebSocket(subpath);
			if (route === undefined) return new Response("Not found", { status: 404 });

			const principal: PluginIngressPrincipal =
				route.options.auth.mode === "admin"
					? {
							actorId: "user:keiko",
							kind: "admin-session",
							scopes: ["*"],
							userId: "u_keiko",
							username: "keiko",
						}
					: {
							actorId: "machine-token:mtok_linux",
							kind: "machine-token",
							scopes: [`ingress:${pluginId}`],
							tokenId: "mtok_linux",
						};
			if (server.upgrade(request, { data: { principal, subpath } })) return undefined;
			return new Response("Upgrade required", { status: 426 });
		},
		hostname: "127.0.0.1",
		port: 0,
		websocket: {
			close(ws: ServerWebSocket<TestSocketData>, code: number, reason: string) {
				const route = ingress.matchWebSocket(ws.data.subpath);
				if (ws.data.adapter !== undefined) {
					void route?.options.close?.(ws.data.adapter, code, reason);
				}
			},
			message(ws: ServerWebSocket<TestSocketData>, raw: string | Buffer) {
				const route = ingress.matchWebSocket(ws.data.subpath);
				if (ws.data.adapter !== undefined) {
					const payload = typeof raw === "string" ? raw : new Uint8Array(raw);
					void route?.options.message(ws.data.adapter, payload);
				}
			},
			open(ws: ServerWebSocket<TestSocketData>) {
				const route = ingress.matchWebSocket(ws.data.subpath);
				if (route === undefined) {
					ws.close(1008, "no_route");
					return;
				}
				const adapter: PluginIngressSocket<unknown> = {
					close: (code, reason) => ws.close(code, reason),
					id: `pws_${Math.random().toString(36).slice(2, 8)}`,
					principal: ws.data.principal,
					requestUrl: `${baseUrl}/ws/plugins/${pluginId}${ws.data.subpath}`,
					send: (data) => {
						ws.send(data);
					},
					state: route.options.createInitialState?.(ws.data.principal),
					subpath: ws.data.subpath,
				};
				ws.data.adapter = adapter;
				void route.options.open?.(adapter, ws.data.principal);
			},
		},
	});
	baseUrl = `http://127.0.0.1:${hostServer.port}`;

	const context = createPluginContext({
		ingress,
		manifest: deviceControlManifest,
	});
	const config = parseDeviceControlConfig({
		blockedAppPatterns: "1password,keepass",
		commandTimeoutMs: 5_000,
		enabled: true,
		hostAdbEnabled: false,
		hostSshEnabled: false,
	});
	const gateway = new DeviceGatewayService(context.logger, config, context.ingress);
	const frameHub = new DeviceFrameHub(gateway);
	const streamRelay = new DeviceStreamRelayHub(gateway);
	const consoleIngress = new LiveConsoleIngressController(context, gateway, frameHub, streamRelay);
	await gateway.start();
	consoleIngress.start();

	const wsBase = baseUrl.replace(/^http/u, "ws");
	return {
		baseUrl,
		cleanup: async () => {
			consoleIngress.stop();
			streamRelay.stop();
			frameHub.stop();
			await gateway.stop();
			await hostServer.stop(true);
		},
		consoleEndpoint: `${wsBase}/ws/plugins/${pluginId}/console`,
		consoleIngress,
		context,
		frameHub,
		gateway,
		nodeEndpoint: `${wsBase}/ws/plugins/${pluginId}/node`,
		streamRelay,
	};
}

function makeTarget(
	targetId: string,
	overrides: Partial<DeviceTargetDescriptor> = {},
): DeviceTargetDescriptor {
	return {
		capabilities: ["frame.capture", "video.stream", "ui.tree", "pointer", "keyboard"],
		captureBackend: "pipewire-portal",
		inputBackend: "libei",
		label: `Linux Desktop (${targetId})`,
		platform: "linux",
		resolution: { height: 1_080, width: 1_920 },
		targetId,
		...overrides,
	};
}

describe("Protocol v2 binary gateway, stream relay hub, and live console passthrough", () => {
	test("negotiates Protocol v2 capabilities in node.hello / host.welcome while preserving v1 compatibility", async () => {
		const harness = await createBinaryHarness();
		let v2Ws: WebSocket | undefined;
		let v1Ws: WebSocket | undefined;
		try {
			const v2Messages: DeviceHostEnvelope[] = [];
			v2Ws = await openWs(harness.nodeEndpoint);
			v2Ws.addEventListener("message", (event) => {
				if (typeof event.data === "string") {
					v2Messages.push(JSON.parse(event.data) as DeviceHostEnvelope);
				}
			});
			v2Ws.send(
				JSON.stringify({
					binaryFrames: true,
					hostname: "arch-workstation",
					nodeId: "node-v2",
					nodeName: "Rust Native Agent",
					protocolVersion: 2,
					targets: [makeTarget("linux:main")],
					type: "node.hello",
					version: "0.56.0",
					videoCodecs: ["h264", "hevc", "jpeg"],
				}),
			);

			await waitFor(() => v2Messages.some((m) => m.type === "host.welcome"));
			const v2Welcome = v2Messages.find(
				(m): m is Extract<DeviceHostEnvelope, { type: "host.welcome" }> =>
					m.type === "host.welcome",
			);
			expect(v2Welcome?.nodeId).toBe("node-v2");
			expect(v2Welcome?.protocolVersion).toBe(2);
			expect(v2Welcome?.binaryFrames).toBe(true);
			expect(v2Welcome?.blockedAppPatterns).toEqual(["1password", "keepass"]);

			const v2Caps = harness.gateway.getNodeCapabilities("linux:main");
			expect(v2Caps).toEqual({
				binaryFrames: true,
				nodeId: "node-v2",
				protocolVersion: 2,
				supportsVideoStream: true,
				videoCodecs: ["h264", "hevc", "jpeg"],
			});

			// Connect legacy Protocol v1 node (no protocolVersion / binaryFrames / videoCodecs)
			const v1Messages: DeviceHostEnvelope[] = [];
			v1Ws = await openWs(harness.nodeEndpoint);
			v1Ws.addEventListener("message", (event) => {
				if (typeof event.data === "string") {
					v1Messages.push(JSON.parse(event.data) as DeviceHostEnvelope);
				}
			});
			v1Ws.send(
				JSON.stringify({
					nodeId: "node-v1",
					nodeName: "Legacy Bun Node",
					targets: [
						makeTarget("legacy:screen", {
							capabilities: ["frame.capture", "pointer", "keyboard"],
						}),
					],
					type: "node.hello",
					version: "0.55.0",
				}),
			);

			await waitFor(() => v1Messages.some((m) => m.type === "host.welcome"));
			const v1Welcome = v1Messages.find(
				(m): m is Extract<DeviceHostEnvelope, { type: "host.welcome" }> =>
					m.type === "host.welcome",
			);
			expect(v1Welcome?.nodeId).toBe("node-v1");
			expect(v1Welcome?.protocolVersion).toBeUndefined();
			expect(v1Welcome?.binaryFrames).toBeUndefined();

			const v1Caps = harness.gateway.getNodeCapabilities("legacy:screen");
			expect(v1Caps).toEqual({
				binaryFrames: false,
				nodeId: "node-v1",
				protocolVersion: 1,
				supportsVideoStream: false,
				videoCodecs: [],
			});
			expect(harness.gateway.sendBinaryToNode("node-v1", new Uint8Array([1, 2, 3]))).toBe(false);
		} finally {
			v2Ws?.close();
			v1Ws?.close();
			await harness.cleanup();
		}
	});

	test("re-syncs blockedAppPatterns to connected nodes on config change", async () => {
		const harness = await createBinaryHarness();
		let ws: WebSocket | undefined;
		try {
			const messages: DeviceHostEnvelope[] = [];
			ws = await openWs(harness.nodeEndpoint);
			ws.addEventListener("message", (event) => {
				if (typeof event.data === "string") {
					messages.push(JSON.parse(event.data) as DeviceHostEnvelope);
				}
			});
			ws.send(
				JSON.stringify({
					nodeId: "node-config-sync",
					nodeName: "Synthetic Agent",
					targets: [makeTarget("linux:sync")],
					type: "node.hello",
					version: "0.65.0",
				}),
			);
			const welcomeMessages = (): Extract<DeviceHostEnvelope, { type: "host.welcome" }>[] =>
				messages.filter(
					(m): m is Extract<DeviceHostEnvelope, { type: "host.welcome" }> =>
						m.type === "host.welcome",
				);
			await waitFor(() => welcomeMessages().length >= 1);
			expect(welcomeMessages().at(-1)?.blockedAppPatterns).toEqual(["1password", "keepass"]);

			await harness.gateway.configure(
				parseDeviceControlConfig({
					blockedAppPatterns: "acmevault, tsukaima webui",
					enabled: true,
				}),
			);
			await waitFor(() => welcomeMessages().length >= 2);
			expect(welcomeMessages().at(-1)?.blockedAppPatterns).toEqual(["acmevault", "tsukaima webui"]);
		} finally {
			ws?.close();
			await harness.cleanup();
		}
	});

	test("resolves gateway.observe() from binary TSKB OBSERVE_BINARY (0x02) frames with raw PNG/JPEG payload and UI nodes", async () => {
		const harness = await createBinaryHarness();
		let nodeWs: WebSocket | undefined;
		try {
			const rawJpegBytes = new Uint8Array([
				0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46,
			]);
			let welcomed = false;
			nodeWs = await openWs(harness.nodeEndpoint);
			nodeWs.addEventListener("message", (event) => {
				if (typeof event.data !== "string") return;
				const env = JSON.parse(event.data) as DeviceHostEnvelope;
				if (env.type === "host.welcome") {
					welcomed = true;
					return;
				}
				if (env.type === "host.command" && env.payload.command === "observe") {
					const packet = encodeTskbFrame({
						flags: packImageFlags(0, "image/jpeg"),
						kind: DeviceBinaryFrameKind.OBSERVE_BINARY,
						meta: {
							activeApp: { appId: "org.kde.konsole", title: "Konsole" },
							captureBackend: "pipewire-portal",
							capturedAtMs: 1_765_800_000_000,
							inputBackend: "libei",
							requestId: env.requestId,
							resolution: { height: 720, width: 1_280 },
							somAnnotated: false,
							targetId: env.payload.options.targetId,
							uiNodes: [
								{
									bounds: { height: 50, width: 120, x: 100, y: 200 },
									interactive: true,
									label: "Run",
									ref: "#1",
									role: "push_button",
								},
							],
						},
						payload: rawJpegBytes,
						seq: 1,
						timestampUs: 1_765_800_000_000_000,
					});
					nodeWs?.send(packet);
				}
			});

			nodeWs.send(
				JSON.stringify({
					binaryFrames: true,
					nodeId: "node-obs-v2",
					nodeName: "Binary Observe Node",
					protocolVersion: 2,
					targets: [makeTarget("linux:obs")],
					type: "node.hello",
					version: "0.56.0",
					videoCodecs: ["h264", "jpeg"],
				}),
			);
			await waitFor(() => welcomed);

			const obs = await harness.gateway.observe({
				includeFrame: true,
				includeUiTree: true,
				maxUiNodes: 50,
				somGrid: false,
				targetId: "linux:obs",
			});

			expect(obs.targetId).toBe("linux:obs");
			expect(obs.captureBackend).toBe("pipewire-portal");
			expect(obs.activeApp?.title).toBe("Konsole");
			expect(obs.resolution).toEqual({ height: 720, width: 1_280 });
			expect(obs.uiNodes).toHaveLength(1);
			expect(obs.uiNodes?.[0]?.label).toBe("Run");
			expect(obs.frame?.mimeType).toBe("image/jpeg");
			expect(obs.frame?.width).toBe(1_280);
			expect(obs.frame?.height).toBe(720);
			expect(new Uint8Array(Buffer.from(obs.frame?.base64Data ?? "", "base64"))).toEqual(
				rawJpegBytes,
			);
		} finally {
			nodeWs?.close();
			await harness.cleanup();
		}
	});

	test("manages DeviceStreamRelayHub lifecycle: stream.start, late-joiner stream.keyframe, zero-copy VIDEO_CHUNK fan-out, stream.stop, and disconnect cleanup", async () => {
		const harness = await createBinaryHarness();
		let nodeWs: WebSocket | undefined;
		try {
			const commands: Array<Extract<DeviceHostEnvelope, { type: "host.command" }>["payload"]> = [];
			let welcomed = false;
			nodeWs = await openWs(harness.nodeEndpoint);
			nodeWs.addEventListener("message", (event) => {
				if (typeof event.data !== "string") return;
				const env = JSON.parse(event.data) as DeviceHostEnvelope;
				if (env.type === "host.welcome") {
					welcomed = true;
					return;
				}
				if (env.type === "host.command") {
					commands.push(env.payload);
					nodeWs?.send(
						JSON.stringify({
							ok: true,
							payload: { ok: true },
							requestId: env.requestId,
							type: "node.result",
						}),
					);
				}
			});

			nodeWs.send(
				JSON.stringify({
					binaryFrames: true,
					nodeId: "node-stream-v2",
					nodeName: "Stream Node",
					protocolVersion: 2,
					targets: [makeTarget("linux:stream")],
					type: "node.hello",
					version: "0.56.0",
					videoCodecs: ["h264", "jpeg"],
				}),
			);
			await waitFor(() => welcomed);

			const sub1Binary: Uint8Array[] = [];
			const sub1Json: DeviceConsoleServerMessage[] = [];
			const sub1: StreamSubscriber = {
				id: "sub-1",
				sendBinary: (p) => sub1Binary.push(p),
				sendJson: (m) => sub1Json.push(m),
			};
			const sub2Binary: Uint8Array[] = [];
			const sub2Json: DeviceConsoleServerMessage[] = [];
			const sub2: StreamSubscriber = {
				id: "sub-2",
				sendBinary: (p) => sub2Binary.push(p),
				sendJson: (m) => sub2Json.push(m),
			};

			// First subscriber -> stream.start
			const info1 = await harness.streamRelay.subscribe("linux:stream", sub1, {
				codec: "h264",
				fps: 30,
				maxWidth: 1_280,
			});
			expect(info1.mode).toBe("webcodecs");
			expect(info1.codec).toBe("h264");
			expect(info1.streamSlot).toBe(0);
			expect(commands).toHaveLength(1);
			expect(commands[0]?.command).toBe("stream.start");

			// Second subscriber -> reuses stream and requests IDR keyframe
			const info2 = await harness.streamRelay.subscribe("linux:stream", sub2, {
				codec: "h264",
				fps: 30,
				maxWidth: 1_280,
			});
			expect(info2.streamId).toBe(info1.streamId);
			expect(info2.streamSlot).toBe(info1.streamSlot);
			expect(commands).toHaveLength(2);
			expect(commands[1]?.command).toBe("stream.keyframe");

			// Zero-copy VIDEO_CHUNK (0x01) fan-out to both subscribers
			const annexBPayload = new Uint8Array([0x00, 0x00, 0x00, 0x01, 0x65, 0x88, 0x84, 0x21]);
			const videoPacket = encodeTskbFrame({
				flags: packVideoFlags(info1.streamSlot, "h264", true),
				kind: DeviceBinaryFrameKind.VIDEO_CHUNK,
				meta: {
					codec: "h264",
					codecString: "avc1.42E01E",
					height: 720,
					streamId: info1.streamId,
					targetId: "linux:stream",
					width: 1_280,
				},
				payload: annexBPayload,
				seq: 42,
				timestampUs: 123_456,
			});
			nodeWs.send(videoPacket);

			await waitFor(() => sub1Binary.length === 1 && sub2Binary.length === 1);
			expect(sub1Binary[0]).toEqual(videoPacket);
			expect(sub2Binary[0]).toEqual(videoPacket);
			const decoded1 = decodeTskbFrame(sub1Binary[0]!);
			expect(decoded1?.seq).toBe(42);
			expect(unpackVideoFlags(decoded1!.flags)).toEqual({
				codec: "h264",
				keyframe: true,
				streamSlot: 0,
			});

			// First unsubscribe leaves stream running; last unsubscribe triggers stream.stop
			harness.streamRelay.unsubscribe("linux:stream", sub1);
			expect(harness.streamRelay.getActiveStream("linux:stream")).not.toBeNull();
			expect(commands.filter((c) => c.command === "stream.stop")).toHaveLength(0);

			harness.streamRelay.unsubscribe("linux:stream", sub2);
			await waitFor(() => commands.some((c) => c.command === "stream.stop"));
			expect(harness.streamRelay.getActiveStream("linux:stream")).toBeNull();

			// Re-subscribing reuses freed slot 0, and node disconnect cleans up & notifies subscribers
			const info3 = await harness.streamRelay.subscribe("linux:stream", sub1, {
				codec: "jpeg",
				fps: 15,
				maxWidth: 960,
			});
			expect(info3.mode).toBe("jpeg-stream");
			expect(info3.streamSlot).toBe(0);

			nodeWs.close(1000, "agent_shutdown");
			await waitFor(() =>
				sub1Json.some(
					(m) =>
						m.type === "console.stream" &&
						m.targetId === "linux:stream" &&
						m.active === false &&
						m.mode === "polling",
				),
			);
			expect(harness.streamRelay.getActiveStream("linux:stream")).toBeNull();
		} finally {
			nodeWs?.close();
			await harness.cleanup();
		}
	});

	test("negotiates live console binary streaming, forwards FAST_INPUT (0x03) with takeover & app fence, and stops stream on console close", async () => {
		const harness = await createBinaryHarness();
		let nodeWs: WebSocket | undefined;
		let consoleWs: WebSocket | undefined;
		try {
			const nodeCommands: Array<Extract<DeviceHostEnvelope, { type: "host.command" }>["payload"]> =
				[];
			const nodeBinaryReceived: Uint8Array[] = [];
			let welcomed = false;

			nodeWs = await openWs(harness.nodeEndpoint);
			nodeWs.addEventListener("message", (event) => {
				if (event.data instanceof ArrayBuffer) {
					nodeBinaryReceived.push(new Uint8Array(event.data));
					return;
				}
				if (typeof event.data !== "string") return;
				const env = JSON.parse(event.data) as DeviceHostEnvelope;
				if (env.type === "host.welcome") {
					welcomed = true;
					return;
				}
				if (env.type === "host.command") {
					nodeCommands.push(env.payload);
					if (env.payload.command === "observe") {
						nodeWs?.send(
							JSON.stringify({
								ok: true,
								payload: {
									capturedAtMs: Date.now(),
									resolution: { height: 1_080, width: 1_920 },
									targetId: env.payload.options.targetId,
									uiNodes: [
										{
											bounds: { height: 40, width: 100, x: 50, y: 60 },
											interactive: true,
											label: "Play",
											ref: "#1",
											role: "button",
										},
									],
								},
								requestId: env.requestId,
								type: "node.result",
							}),
						);
						return;
					}
					nodeWs?.send(
						JSON.stringify({
							ok: true,
							payload: { ok: true },
							requestId: env.requestId,
							type: "node.result",
						}),
					);
				}
			});

			nodeWs.send(
				JSON.stringify({
					binaryFrames: true,
					nodeId: "node-console-v2",
					nodeName: "Console Stream Node",
					protocolVersion: 2,
					targets: [makeTarget("linux:game")],
					type: "node.hello",
					version: "0.56.0",
					videoCodecs: ["h264", "jpeg"],
				}),
			);
			await waitFor(() => welcomed);

			const consoleJson: DeviceConsoleServerMessage[] = [];
			const consoleBinary: Uint8Array[] = [];
			consoleWs = await openWs(harness.consoleEndpoint);
			consoleWs.addEventListener("message", (event) => {
				if (typeof event.data === "string") {
					consoleJson.push(JSON.parse(event.data) as DeviceConsoleServerMessage);
				} else if (event.data instanceof ArrayBuffer) {
					consoleBinary.push(new Uint8Array(event.data));
				}
			});

			// Subscribe with preferStream: "auto" & som: true
			consoleWs.send(
				JSON.stringify({
					fps: 30,
					maxWidth: 1_280,
					preferStream: "auto",
					som: true,
					targetId: "linux:game",
					type: "console.subscribe",
				}),
			);

			await waitFor(() =>
				consoleJson.some((m) => m.type === "console.stream" && m.active === true),
			);
			const streamMsg = consoleJson.find(
				(m): m is Extract<DeviceConsoleServerMessage, { type: "console.stream" }> =>
					m.type === "console.stream" && m.active === true,
			);
			expect(streamMsg?.codec).toBe("h264");
			expect(streamMsg?.mode).toBe("webcodecs");
			expect(streamMsg?.streamSlot).toBe(0);

			// Low-frequency console.tree is pushed when som: true
			await waitFor(() => consoleJson.some((m) => m.type === "console.tree"));
			const treeMsg = consoleJson.find(
				(m): m is Extract<DeviceConsoleServerMessage, { type: "console.tree" }> =>
					m.type === "console.tree",
			);
			expect(treeMsg?.uiNodes).toHaveLength(1);
			expect(treeMsg?.uiNodes[0]?.label).toBe("Play");

			// console.request_keyframe triggers stream.keyframe
			consoleWs.send(JSON.stringify({ type: "console.request_keyframe" }));
			await waitFor(() => nodeCommands.some((c) => c.command === "stream.keyframe"));

			// Node pushes VIDEO_CHUNK -> console receives raw TSKB packet directly
			const chunk = encodeTskbFrame({
				flags: packVideoFlags(streamMsg!.streamSlot!, "h264", true),
				kind: DeviceBinaryFrameKind.VIDEO_CHUNK,
				payload: new Uint8Array([0x00, 0x00, 0x00, 0x01, 0x67, 0x42]),
				seq: 1,
				timestampUs: 999,
			});
			nodeWs.send(chunk);
			await waitFor(() => consoleBinary.length === 1);
			expect(isTskbFrame(consoleBinary[0]!)).toBe(true);
			expect(consoleBinary[0]).toEqual(chunk);

			// FAST_INPUT before takeover is rejected with console.error
			const fastInput = encodeTskbFrame({
				flags: packFastInputFlags(7, FastInputAction.pointer_down),
				kind: DeviceBinaryFrameKind.FAST_INPUT,
				payload: encodeFastInputPayload({
					code: 0,
					deltaX: 0,
					deltaY: 0,
					modifiers: 0x02,
					xTenths: 5_000,
					yTenths: 2_500,
				}),
				seq: 10,
				timestampUs: 5_000,
			});
			consoleWs.send(fastInput);
			await waitFor(() =>
				consoleJson.some((m) => m.type === "console.error" && m.code === "takeover_required"),
			);
			expect(nodeBinaryReceived).toHaveLength(0);

			// Enable takeover, then send FAST_INPUT -> forwarded to node with rewritten streamSlot 0
			consoleWs.send(JSON.stringify({ active: true, leaseMs: 15_000, type: "console.takeover" }));
			await waitFor(() => consoleJson.some((m) => m.type === "console.ack" && m.ok === true));

			consoleWs.send(fastInput);
			await waitFor(() => nodeBinaryReceived.length === 1);
			const forwardedFrame = decodeTskbFrame(nodeBinaryReceived[0]!);
			expect(forwardedFrame?.kind).toBe(DeviceBinaryFrameKind.FAST_INPUT);
			expect(unpackStreamSlot(forwardedFrame!.flags)).toBe(0);
			expect(unpackFastInputFlags(forwardedFrame!.flags).action).toBe(FastInputAction.pointer_down);
			expect(decodeFastInputPayload(forwardedFrame!.payload)).toEqual({
				code: 0,
				deltaX: 0,
				deltaY: 0,
				modifiers: 0x02,
				xTenths: 5_000,
				yTenths: 2_500,
			});

			// Sensitive app policy fence blocks FAST_INPUT even during takeover
			nodeWs.send(
				JSON.stringify({
					nodeId: "node-console-v2",
					payload: {
						event: "targets.updated",
						occurredAtMs: Date.now(),
						targets: [
							makeTarget("linux:game", {
								activeApp: { appId: "1password", title: "1Password Vault" },
							}),
						],
					},
					type: "node.event",
				}),
			);
			await waitFor(
				() => harness.gateway.findTarget("linux:game")?.target.activeApp?.appId === "1password",
			);
			const blockedRes = harness.streamRelay.forwardFastInput("linux:game", fastInput, {
				requireTakeover: true,
				takeoverActive: true,
			});
			expect(blockedRes).toEqual({ forwarded: false, reason: "blocked_sensitive_app" });

			// Closing console socket unsubscribes and triggers stream.stop
			consoleWs.close();
			await waitFor(() => nodeCommands.some((c) => c.command === "stream.stop"));
			expect(harness.streamRelay.getActiveStream("linux:game")).toBeNull();
		} finally {
			consoleWs?.close();
			nodeWs?.close();
			await harness.cleanup();
		}
	});
});
