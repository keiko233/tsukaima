import { describe, expect, test } from "bun:test";
import {
	decodeFencedFastInputFrame,
	decodeTskbFrame,
	DeviceBinaryFrameKind,
	encodeFastInputPayload,
	encodeTskbFrame,
	FastInputAction,
	packFastInputFlags,
	packImageFlags,
	TSKB_EXT_FENCE_V1,
	type ActionChunk,
	type ActionChunkResult,
	type CandidateElement,
	type DeviceActRequest,
	type DeviceHostCommandPayload,
	type DeviceObserveOptions,
	type DeviceObservationResult,
	type DeviceTargetFenceState,
} from "@tsukaima/contracts";
import {
	createPluginContext,
	LocalIngressBridge,
	LocalRpcBridge,
	type PluginIngressPrincipal,
	type PluginIngressSocket,
	type PluginMediaRecord,
} from "@tsukaima/sdk";
import {
	DeviceFrameHub,
	DeviceGatewayService,
	DeviceStreamRelayHub,
	deviceControlManifest,
	LiveConsoleIngressController,
	parseDeviceControlConfig,
	registerDeviceControlRpc,
	selectStreamCodec,
} from "./index.ts";
import {
	DEFAULT_AV1_CODEC,
	DEFAULT_HEVC_CODEC,
	resolveCodecString,
} from "./ui-webcodecs-renderer.ts";

// Minimal valid 1x1 RGB PNG for Android/Redroid PNG dHash testing
const TINY_1X1_PNG_BASE64 =
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

async function waitFor(predicate: () => boolean, timeoutMs = 2_000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (!predicate()) {
		if (Date.now() >= deadline) throw new Error("Timed out waiting for condition");
		await Bun.sleep(5);
	}
}

function openMockIngressWs(
	ingress: LocalIngressBridge,
	subpath: "/node" | "/console",
	onServerData?: (data: string | Uint8Array) => void,
) {
	const route = ingress.matchWebSocket(subpath);
	if (route === undefined) throw new Error(`Missing WS route: ${subpath}`);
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
					scopes: ["ingress:device-control"],
					tokenId: "mtok_linux",
				};
	const binaryReceived: Uint8Array[] = [];
	const jsonReceived: Record<string, unknown>[] = [];
	let closed = false;
	const socket: PluginIngressSocket<unknown> = {
		close: (code = 1000, reason = "") => {
			if (closed) return;
			closed = true;
			void route.options.close?.(socket, code, reason);
		},
		id: `pws_${Math.random().toString(36).slice(2, 8)}`,
		principal,
		requestUrl: `http://127.0.0.1/ws/plugins/device-control${subpath}`,
		send: (data) => {
			if (typeof data === "string") {
				jsonReceived.push(JSON.parse(data) as Record<string, unknown>);
				onServerData?.(data);
			} else {
				const bytes = data instanceof Uint8Array ? new Uint8Array(data) : new Uint8Array(data);
				binaryReceived.push(bytes);
				onServerData?.(bytes);
			}
		},
		state: route.options.createInitialState?.(principal),
		subpath,
	};
	void route.options.open?.(socket, principal);
	return {
		binaryReceived,
		close: (code = 1000, reason = "") => socket.close(code, reason),
		jsonReceived,
		send: (payload: string | Uint8Array) => void route.options.message(socket, payload),
	};
}

async function createFastPathHarness() {
	const rpc = new LocalRpcBridge();
	const mediaRecords: PluginMediaRecord[] = [];
	const ingress = new LocalIngressBridge({
		baseUrl: () => "http://127.0.0.1:19999",
		grantedPermissions: deviceControlManifest.permissions,
		pluginId: "device-control",
	});
	const context = createPluginContext({
		ingress,
		manifest: deviceControlManifest,
		media: {
			findById: async (id) => mediaRecords.find((m) => m.id === id),
			findBySha: async (sha) => mediaRecords.find((m) => m.sha256 === sha),
			readBytes: async () => new Uint8Array(),
			stageToTempFile: async () => {
				throw new Error("not implemented");
			},
			store: async (input) => {
				const rec: PluginMediaRecord = {
					createdAt: new Date().toISOString(),
					durationMs: null,
					expiresAt: null,
					height: input.height ?? 1_080,
					id: `media_${mediaRecords.length + 1}`,
					kind: input.kind,
					mimeType: input.mimeType ?? "image/png",
					sha256: "deadbeef",
					sizeBytes: input.bytes.byteLength,
					source: input.source ?? "generated",
					width: input.width ?? 1_920,
				};
				mediaRecords.push(rec);
				return rec;
			},
		},
		pluginId: "device-control",
		rpc,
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
	registerDeviceControlRpc(context, gateway, undefined, undefined, frameHub);
	await gateway.start();
	consoleIngress.start();

	return {
		cleanup: async () => {
			consoleIngress.stop();
			await gateway.stop();
		},
		frameHub,
		gateway,
		ingress,
		mediaRecords,
		rpc,
		streamRelay,
	};
}

describe("plugins/device-control Cloud Decision Fast-Path gateway & TSKB_EXT_FENCE_V1", () => {
	test("negotiates TSKB_EXT_FENCE_V1 handshake, tracks preempt/topology counters, and preserves legacy v2 compatibility", async () => {
		const h = await createFastPathHarness();
		try {
			const linuxWs = openMockIngressWs(h.ingress, "/node");
			linuxWs.send(
				JSON.stringify({
					agentBootNonce: "0123456789abcdef",
					binaryFrames: true,
					extensions: [TSKB_EXT_FENCE_V1, "unknown_future_ext"],
					nodeId: "node-linux",
					nodeName: "Wayland Desktop",
					protocolVersion: 2,
					targets: [
						{
							activeApp: { appId: "org.mozilla.firefox", title: "GitHub", windowId: "w1" },
							capabilities: ["frame.capture", "video.stream", "ui.tree", "pointer", "keyboard"],
							label: "DP-1",
							platform: "linux",
							resolution: { height: 1_080, width: 1_920 },
							targetId: "linux:dp-1",
						},
					],
					type: "node.hello",
					version: "0.59.1",
					videoCodecs: ["h264", "av1", "jpeg"],
				}),
			);
			await waitFor(() => linuxWs.jsonReceived.length >= 1);
			expect(linuxWs.jsonReceived[0]).toMatchObject({
				agentBootNonce: "0123456789abcdef",
				binaryFrames: true,
				extensions: [TSKB_EXT_FENCE_V1],
				nodeId: "node-linux",
				type: "host.welcome",
			});

			const initialFence = (await h.rpc.invoke("fenceState", {
				targetId: "linux:dp-1",
			})) as DeviceTargetFenceState;
			expect(initialFence).toMatchObject({
				agentBootNonce: "0123456789abcdef",
				devicePreemptSeq: 0,
				supported: true,
				topologyVersion: 1,
				tskbExtFenceV1: true,
			});

			// human.intervened updates devicePreemptSeq; targets.updated updates topologyVersion
			linuxWs.send(
				JSON.stringify({
					nodeId: "node-linux",
					payload: {
						agentBootNonce: "0123456789abcdef",
						cooldownMs: 50,
						devicePreemptSeq: 4,
						event: "human.intervened",
						occurredAtMs: Date.now(),
						reason: "evdev physical click",
						targetId: "linux:dp-1",
					},
					type: "node.event",
				}),
			);
			linuxWs.send(
				JSON.stringify({
					nodeId: "node-linux",
					payload: {
						event: "targets.updated",
						occurredAtMs: Date.now(),
						targets: [
							{
								capabilities: ["frame.capture", "pointer", "keyboard"],
								label: "DP-1 Rotated",
								platform: "linux",
								resolution: { height: 1_920, width: 1_080 },
								targetId: "linux:dp-1",
							},
						],
						topologyVersion: 3,
					},
					type: "node.event",
				}),
			);
			const updatedFence = (await h.rpc.invoke("fenceState", {
				targetId: "linux:dp-1",
			})) as DeviceTargetFenceState;
			expect(updatedFence.devicePreemptSeq).toBe(4);
			expect(updatedFence.topologyVersion).toBe(3);

			// Legacy v2 node without extensions omits extensions/agentBootNonce in host.welcome
			const legacyWs = openMockIngressWs(h.ingress, "/node");
			legacyWs.send(
				JSON.stringify({
					binaryFrames: true,
					nodeId: "node-legacy",
					nodeName: "Legacy Node",
					protocolVersion: 2,
					targets: [
						{
							capabilities: ["frame.capture", "pointer"],
							label: "X11",
							platform: "linux",
							resolution: { height: 720, width: 1_280 },
							targetId: "linux:legacy",
						},
					],
					type: "node.hello",
					version: "0.58.0",
				}),
			);
			await waitFor(() => legacyWs.jsonReceived.length >= 1);
			expect(legacyWs.jsonReceived[0]?.extensions).toBeUndefined();
			expect(legacyWs.jsonReceived[0]?.agentBootNonce).toBeUndefined();

			const legacyFence = (await h.rpc.invoke("fenceState", {
				targetId: "linux:legacy",
			})) as DeviceTargetFenceState;
			expect(legacyFence.supported).toBe(false);
			expect(legacyFence.tskbExtFenceV1).toBe(false);
		} finally {
			await h.cleanup();
		}
	});

	test("B1 regression: auto-stamps browser meta_len=0 Live Console takeover frames into operator_takeover and rejects stale agent sendFastInput", async () => {
		const h = await createFastPathHarness();
		try {
			const nodeWs = openMockIngressWs(h.ingress, "/node");
			nodeWs.send(
				JSON.stringify({
					agentBootNonce: "aabbccddeeff0011",
					binaryFrames: true,
					extensions: [TSKB_EXT_FENCE_V1],
					nodeId: "node-b1",
					nodeName: "Wayland B1",
					protocolVersion: 2,
					targets: [
						{
							capabilities: ["frame.capture", "video.stream", "pointer", "keyboard"],
							label: "Wayland",
							platform: "linux",
							resolution: { height: 1_080, width: 1_920 },
							targetId: "linux:b1",
						},
					],
					type: "node.hello",
					version: "0.59.1",
					videoCodecs: ["h264"],
				}),
			);
			await waitFor(() => nodeWs.jsonReceived.length >= 1);

			// Valid agent sendFastInput succeeds at devicePreemptSeq=0
			const okFast = (await h.rpc.invoke("sendFastInput", {
				action: "pointer_move",
				fence: {
					agentBootNonce: "aabbccddeeff0011",
					devicePreemptSeq: 0,
					runnerRunEpoch: 1,
					topologyVersion: 1,
				},
				outputId: "DP-1",
				payload: { code: 0, deltaX: 0, deltaY: 0, modifiers: 0, xTenths: 4_000, yTenths: 5_000 },
				seq: 11,
				targetId: "linux:b1",
			})) as { ok: boolean; reason?: string; sent: boolean };
			expect(okFast).toMatchObject({ ok: true, sent: true });
			expect(nodeWs.binaryReceived.length).toBe(1);
			const agentDecoded = decodeFencedFastInputFrame(decodeTskbFrame(nodeWs.binaryReceived[0]!)!);
			expect(agentDecoded?.fenceMeta).toEqual({
				fence: {
					agentBootNonce: "aabbccddeeff0011",
					devicePreemptSeq: 0,
					runnerRunEpoch: 1,
					topologyVersion: 1,
				},
				outputId: "DP-1",
				source: "agent_fast_path",
			});

			// Unfenced browser packet without active takeover is rejected
			const browserRawPacket = encodeTskbFrame({
				flags: packFastInputFlags(0, FastInputAction.pointer_down),
				kind: DeviceBinaryFrameKind.FAST_INPUT,
				payload: encodeFastInputPayload({
					code: 1,
					deltaX: 0,
					deltaY: 0,
					modifiers: 0,
					xTenths: 3_200,
					yTenths: 4_800,
				}),
				seq: 20,
				timestampUs: 555_000,
			});
			const blockedTakeover = h.streamRelay.forwardFastInput("linux:b1", browserRawPacket, {
				requireTakeover: true,
				takeoverActive: false,
			});
			expect(blockedTakeover.forwarded).toBe(false);

			// With active takeover, server auto-stamps meta_len=0 packet as source: "operator_takeover" and bumps devicePreemptSeq!
			const stampedForward = h.streamRelay.forwardFastInput("linux:b1", browserRawPacket, {
				requireTakeover: true,
				takeoverActive: true,
			});
			expect(stampedForward.forwarded).toBe(true);
			expect(nodeWs.binaryReceived.length).toBe(2);
			const takeoverDecoded = decodeFencedFastInputFrame(
				decodeTskbFrame(nodeWs.binaryReceived[1]!)!,
			);
			expect(takeoverDecoded?.fenceMeta).toMatchObject({
				agentBootNonce: "aabbccddeeff0011",
				source: "operator_takeover",
			});

			// Subsequent agent sendFastInput with old devicePreemptSeq=0 is immediately fenced out!
			const staleFast = (await h.rpc.invoke("sendFastInput", {
				action: "pointer_up",
				fence: {
					agentBootNonce: "aabbccddeeff0011",
					devicePreemptSeq: 0,
					runnerRunEpoch: 1,
					topologyVersion: 1,
				},
				payload: { code: 1, deltaX: 0, deltaY: 0, modifiers: 0, xTenths: 3_200, yTenths: 4_800 },
				targetId: "linux:b1",
			})) as { ok: boolean; reason?: string; sent: boolean };
			expect(staleFast.ok).toBe(false);
			expect(staleFast.sent).toBe(false);
		} finally {
			await h.cleanup();
		}
	});

	test("executes fastPathObserve and dispatchActionChunk on remote Linux TSKB_EXT_FENCE_V1 nodes without polluting chat MediaStore", async () => {
		const h = await createFastPathHarness();
		try {
			const candidate: CandidateElement = {
				bbox10k: [1_000, 2_000, 2_400, 2_800],
				id: "e001",
				label: "Approve PR",
				outputId: "DP-1",
				patchDhash64: "1122334455667788",
				role: "push button",
				source: "atspi",
				suspectRiskTags: [],
			};
			const nodeWs = openMockIngressWs(h.ingress, "/node", (raw) => {
				if (typeof raw !== "string") return;
				const msg = JSON.parse(raw) as {
					payload?: DeviceHostCommandPayload;
					requestId?: string;
					type?: string;
				};
				if (msg.type !== "host.command" || !msg.requestId || !msg.payload) return;
				if (msg.payload.command === "observe") {
					expect(msg.payload.options.fastPathSom).toBe(true);
					const tskb = encodeTskbFrame({
						flags: packImageFlags(0, "image/jpeg"),
						kind: DeviceBinaryFrameKind.OBSERVE_BINARY,
						meta: {
							activeApp: { appId: "firefox", title: "PR", windowId: "w9" },
							candidates: [candidate],
							capturedAtMs: Date.now(),
							frameSeq: 88,
							outputFrame: {
								logicalInjectSize: { height: 1_080, width: 1_920 },
								outputId: "DP-1",
								physicalCaptureSize: { height: 1_080, width: 1_920 },
								scaleMilli: 1_000,
								topologyVersion: 1,
								transformRot: 0,
							},
							privacyRedactedRegions: 1,
							requestId: msg.requestId,
							resolution: { height: 1_080, width: 1_920 },
							somAnnotated: true,
							targetId: "linux:som",
						},
						payload: new Uint8Array([0xff, 0xd8, 0xff, 0xd9]),
						seq: 88,
						timestampUs: Date.now() * 1_000,
					});
					nodeWs.send(tskb);
				} else if (msg.payload.command === "act.chunk") {
					const chunkResult: ActionChunkResult = {
						completedSteps: msg.payload.chunk.steps.length,
						latestFence: msg.payload.chunk.fence,
						ok: true,
						settledFrameSeq: 89,
						targetId: "linux:som",
						totalSteps: msg.payload.chunk.steps.length,
					};
					nodeWs.send(
						JSON.stringify({
							ok: true,
							payload: chunkResult,
							requestId: msg.requestId,
							type: "node.result",
						}),
					);
				}
			});

			nodeWs.send(
				JSON.stringify({
					agentBootNonce: "1234567890abcdef",
					binaryFrames: true,
					extensions: [TSKB_EXT_FENCE_V1],
					nodeId: "node-som",
					nodeName: "Wayland SoM",
					protocolVersion: 2,
					targets: [
						{
							capabilities: ["frame.capture", "ui.tree", "pointer", "keyboard"],
							label: "DP-1",
							platform: "linux",
							resolution: { height: 1_080, width: 1_920 },
							targetId: "linux:som",
						},
					],
					type: "node.hello",
					version: "0.59.1",
				}),
			);
			await waitFor(() => nodeWs.jsonReceived.length >= 1);

			const obs = (await h.rpc.invoke("fastPathObserve", {
				outputId: "DP-1",
				privacyFailClosed: true,
				targetId: "linux:som",
			})) as DeviceObservationResult;
			expect(obs.frameSeq).toBe(88);
			expect(obs.candidates?.length).toBe(1);
			expect(obs.candidates?.[0]?.id).toBe("e001");
			expect(obs.privacyRedactedRegions).toBe(1);
			expect(h.mediaRecords.length).toBe(0);

			const chunk: ActionChunk = {
				abortOnStagnation: true,
				expectedFocusWindowHash: "cbf29ce484222325",
				fence: {
					agentBootNonce: "1234567890abcdef",
					devicePreemptSeq: 0,
					runnerRunEpoch: 2,
					topologyVersion: 1,
				},
				outputFrame: obs.outputFrame!,
				referenceFrameSeq: 88,
				resolvedCandidates: [candidate],
				resolvedTextSlots: {},
				steps: [
					{ button: "left", op: "click", outputId: "DP-1", requireCasLock: true, targetId: "e001" },
				],
			};
			const dispatched = (await h.rpc.invoke("dispatchActionChunk", {
				chunk,
				targetId: "linux:som",
			})) as ActionChunkResult;
			expect(dispatched.ok).toBe(true);
			expect(dispatched.settledFrameSeq).toBe(89);
		} finally {
			await h.cleanup();
		}
	});

	test("supports built-in Android/Redroid targets with android_uiautomator + grid_15x10 fallback and translates ActionChunk steps", async () => {
		const h = await createFastPathHarness();
		try {
			const recordedActs: DeviceActRequest[] = [];
			let gameMode = false;
			h.gateway.mountLocalNode({
				handler: async (command) => {
					if (command.command === "observe") {
						const obs: DeviceObservationResult = {
							capturedAtMs: Date.now(),
							frame: {
								base64Data: TINY_1X1_PNG_BASE64,
								height: 720,
								mimeType: "image/png",
								width: 1_280,
							},
							resolution: { height: 720, width: 1_280 },
							targetId: "android:redroid-1",
							uiNodes: gameMode
								? []
								: [
										{
											bounds: { height: 80, width: 200, x: 100, y: 200 },
											editable: true,
											enabled: true,
											interactive: true,
											label: "Search query",
											ref: "#1",
											role: "EditText",
										},
										{
											bounds: { height: 60, width: 180, x: 400, y: 500 },
											enabled: true,
											interactive: true,
											label: "Delete account",
											ref: "#2",
											role: "Button",
										},
									],
						};
						return obs;
					}
					if (command.command === "act") {
						recordedActs.push(command.request);
						return {
							completedSteps: command.request.steps.length,
							ok: true,
							targetId: "android:redroid-1",
							totalSteps: command.request.steps.length,
						};
					}
					return { ok: true };
				},
				nodeId: "builtin:host-adb",
				nodeName: "Host ADB",
				targets: [
					{
						capabilities: ["frame.capture", "ui.tree", "touch", "keyboard", "system"],
						label: "Redroid 14",
						platform: "android",
						resolution: { height: 720, width: 1_280 },
						targetId: "android:redroid-1",
					},
				],
				version: "0.59.1",
			});

			const fenceState = (await h.rpc.invoke("fenceState", {
				targetId: "android:redroid-1",
			})) as DeviceTargetFenceState;
			expect(fenceState.supported).toBe(true);
			expect(fenceState.tskbExtFenceV1).toBe(false);
			expect(fenceState.agentBootNonce).toMatch(/^[0-9a-f]{16}$/u);

			// UIAutomator grounding + static risk tag annotation
			const uiObs = (await h.rpc.invoke("fastPathObserve", {
				targetId: "android:redroid-1",
			})) as DeviceObservationResult;
			expect(uiObs.candidates?.length).toBe(2);
			expect(uiObs.candidates?.[0]?.source).toBe("android_uiautomator");
			expect(uiObs.candidates?.[1]?.suspectRiskTags).toContain("destructive_verb");

			// Dispatch ActionChunk (click + type_slot + scroll + key + wait_settled)
			const chunk: ActionChunk = {
				abortOnStagnation: true,
				expectedFocusWindowHash: "none",
				fence: {
					agentBootNonce: fenceState.agentBootNonce,
					devicePreemptSeq: fenceState.devicePreemptSeq,
					runnerRunEpoch: 1,
					topologyVersion: fenceState.topologyVersion,
				},
				outputFrame: uiObs.outputFrame!,
				referenceFrameSeq: uiObs.frameSeq ?? 1,
				resolvedCandidates: [...(uiObs.candidates ?? [])],
				resolvedTextSlots: { q: "Arknights sanity" },
				steps: [
					{
						button: "left",
						op: "click",
						outputId: "android:redroid-1",
						requireCasLock: true,
						targetId: "e001",
					},
					{
						clearFirst: false,
						method: "auto",
						op: "type_slot",
						outputId: "android:redroid-1",
						pasteChord: "auto",
						textSlotKey: "q",
					},
					{
						anchor10k: [5_000, 5_000],
						dx10k: 0,
						dy10k: 2_000,
						op: "scroll",
						outputId: "android:redroid-1",
					},
					{ chord: "enter", op: "key", outputId: "android:redroid-1" },
					{
						maxWaitMs: 60,
						op: "wait_settled",
						outputId: "android:redroid-1",
						quietDiffRatio: 0.0025,
					},
				],
			};
			const res = (await h.rpc.invoke("dispatchActionChunk", {
				chunk,
				targetId: "android:redroid-1",
			})) as ActionChunkResult;
			expect(res.ok).toBe(true);
			expect(res.completedSteps).toBe(5);
			expect(recordedActs.length).toBe(4);
			expect(recordedActs[0]?.steps[0]?.kind).toBe("touch");

			// ADR 0017: empty uiNodes no longer emits 150 grid_15x10 noise cells by default;
			// explicit deprecated opt-in via groundingOrder=["grid_15x10"] remains supported.
			gameMode = true;
			const defaultGameObs = (await h.rpc.invoke("fastPathObserve", {
				targetId: "android:redroid-1",
			})) as DeviceObservationResult;
			expect(defaultGameObs.candidates?.length ?? 0).toBe(0);
			const optInGameObs = (await h.rpc.invoke("fastPathObserve", {
				groundingOrder: ["grid_15x10"],
				targetId: "android:redroid-1",
			})) as DeviceObservationResult;
			expect(optInGameObs.candidates?.length).toBe(150);
			expect(optInGameObs.candidates?.every((c) => c.source === "grid_15x10")).toBe(true);
		} finally {
			await h.cleanup();
		}
	});

	test("passive annotateSom=false observe forwards controls without clobbering cached candidates", async () => {
		const h = await createFastPathHarness();
		try {
			const observeOptions: DeviceObserveOptions[] = [];
			const recordedActs: DeviceActRequest[] = [];
			let observeCount = 0;
			h.gateway.mountLocalNode({
				handler: async (command) => {
					if (command.command === "observe") {
						observeOptions.push(command.options);
						observeCount += 1;
						return {
							...(observeCount === 1
								? {
										candidates: [
											{
												bbox10k: [5_000, 5_000, 6_000, 6_000],
												id: "e001" as const,
												label: "Annotated target",
												outputId: "DP-1",
												patchDhash64: "1111111111111111",
												role: "push button",
												source: "android_uiautomator" as const,
												suspectRiskTags: [],
											},
										],
									}
								: {}),
							capturedAtMs: Date.now(),
							frame: {
								base64Data: Buffer.from([0xff, 0xd8, 0xff, 0xd9]).toString("base64"),
								height: 720,
								mimeType: "image/jpeg" as const,
								width: 1_280,
							},
							frameSeq: observeCount,
							resolution: { height: 720, width: 1_280 },
							targetId: "android:redroid-1",
						} satisfies DeviceObservationResult;
					}
					if (command.command === "act") {
						recordedActs.push(command.request);
						return {
							completedSteps: command.request.steps.length,
							ok: true,
							targetId: "android:redroid-1",
							totalSteps: command.request.steps.length,
						};
					}
					return { ok: true };
				},
				nodeId: "builtin:host-adb",
				nodeName: "Host ADB",
				targets: [
					{
						capabilities: ["frame.capture", "ui.tree", "touch", "keyboard", "system"],
						label: "Redroid 14",
						platform: "android",
						resolution: { height: 720, width: 1_280 },
						targetId: "android:redroid-1",
					},
				],
				version: "0.65.0",
			});

			const annotated = (await h.rpc.invoke("fastPathObserve", {
				targetId: "android:redroid-1",
			})) as DeviceObservationResult;
			expect(annotated.candidates?.[0]?.label).toBe("Annotated target");
			expect(observeOptions[0]).toMatchObject({
				fastPathSom: true,
				includeUiTree: true,
				maxUiNodes: 240,
				somGrid: true,
			});
			expect(observeOptions[0]?.roi).toBeUndefined();

			const passive = (await h.rpc.invoke("fastPathObserve", {
				annotateSom: false,
				includeUiTree: false,
				privacyFailClosed: true,
				roi: { height: 400, width: 400, x: 100, y: 200 },
				targetId: "android:redroid-1",
			})) as DeviceObservationResult;
			expect(passive.frameSeq).toBe(2);
			expect(passive.candidates).toBeUndefined();
			expect(observeOptions[1]).toMatchObject({
				fastPathSom: false,
				includeUiTree: false,
				privacyFailClosed: true,
				roi: { height: 400, width: 400, x: 100, y: 200 },
				somGrid: false,
			});

			const fenceState = (await h.rpc.invoke("fenceState", {
				targetId: "android:redroid-1",
			})) as DeviceTargetFenceState;
			const dispatched = (await h.rpc.invoke("dispatchActionChunk", {
				chunk: {
					abortOnStagnation: true,
					expectedFocusWindowHash: "none",
					fence: {
						agentBootNonce: fenceState.agentBootNonce,
						devicePreemptSeq: fenceState.devicePreemptSeq,
						runnerRunEpoch: 1,
						topologyVersion: fenceState.topologyVersion,
					},
					outputFrame: annotated.outputFrame!,
					referenceFrameSeq: 1,
					resolvedCandidates: [],
					resolvedTextSlots: {},
					steps: [
						{
							button: "left",
							op: "click",
							outputId: "DP-1",
							requireCasLock: true,
							targetId: "e001",
						},
					],
				},
				targetId: "android:redroid-1",
			})) as ActionChunkResult;
			expect(dispatched.ok).toBe(true);
			expect(recordedActs[0]?.steps[0]).toMatchObject({
				action: "tap",
				kind: "touch",
				x: 550,
				y: 550,
			});
		} finally {
			await h.cleanup();
		}
	});

	test("H1 regression: selectStreamCodec negotiates av1 and resolveCodecString returns av01.0.08M.08", () => {
		expect(selectStreamCodec("av1", ["h264", "av1", "jpeg"])).toBe("av1");
		expect(resolveCodecString("av1", new Uint8Array([1, 2, 3]), undefined)).toBe(DEFAULT_AV1_CODEC);
		expect(resolveCodecString("hevc", new Uint8Array([1, 2, 3]), undefined)).toBe(
			DEFAULT_HEVC_CODEC,
		);
		expect(
			resolveCodecString("av1", new Uint8Array(), {
				codec: "av1",
				codecString: "av01.0.12M.10",
				height: 1_080,
				streamId: "s1",
				targetId: "t1",
				width: 1_920,
			}),
		).toBe("av01.0.12M.10");
	});
});
