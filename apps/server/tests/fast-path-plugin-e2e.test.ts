import { describe, expect, test } from "bun:test";
import {
	decodeFastInputPayload,
	decodeTskbFrame,
	DeviceBinaryFrameKind,
	encodeTskbFrame,
	FastInputAction,
	fastInputFenceMetaSchema,
	packImageFlags,
	TSKB_EXT_FENCE_V1,
	type ActionChunk,
	type CandidateElement,
	type DeviceActiveApp,
} from "@tsukaima/contracts";
import { migrateDomainDatabase, openDomainDatabase, type TsukaimaDatabase } from "@tsukaima/db";
import {
	createPluginContext,
	LocalIngressBridge,
	LocalRpcBridge,
	type PluginIngressPrincipal,
	type PluginIngressSocket,
	type PluginMediaRecord,
} from "@tsukaima/sdk";
import { deviceControlManifest, deviceControlPlugin } from "@tsukaima-plugin/device-control";
import { createPluginDeviceGoalPort } from "../src/lifecycle/goal-coordinator.ts";
import { DeviceGoalAdapter } from "../src/services/goals/device-goal-adapter.ts";
import {
	computeActiveAppFocusWindowHash,
	fnv1a64Hex,
} from "../src/services/goals/fast-path-port-wiring.ts";
import { GeminiDecisionClient } from "../src/services/goals/gemini-decision-client.ts";
import { GoalAdapterRegistry } from "../src/services/goals/goal-adapter.ts";
import type { GoalCallerIdentity } from "../src/services/goals/goal-authorization.ts";
import { GoalNotifier } from "../src/services/goals/goal-notifier.ts";
import { GoalRepository } from "../src/services/goals/goal-repository.ts";
import { GoalRunner } from "../src/services/goals/goal-runner.ts";
import { GoalService } from "../src/services/goals/goal-service.ts";
import type { PluginHost } from "../src/services/plugin-host.ts";

const adminCaller: GoalCallerIdentity = { chatKind: "webui", isAdmin: true, userId: "admin-e2e" };
const BOOT_NONCE = "cafebabe12345678";
const ACTIVE_APP: DeviceActiveApp = {
	appId: "org.mozilla.firefox",
	title: "PR #300 - Tsukaima",
	windowId: "win-42",
};

async function withTestDb<T>(fn: (db: TsukaimaDatabase) => Promise<T>): Promise<T> {
	const db = await openDomainDatabase(":memory:");
	migrateDomainDatabase(db);
	try {
		return await fn(db);
	} finally {
		db.$client.close();
	}
}

async function waitFor(predicate: () => boolean, timeoutMs = 3_000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		if (predicate()) return;
		await Bun.sleep(10);
	}
	throw new Error("Timed out waiting for E2E condition");
}

function openIngressSocket(
	ingress: LocalIngressBridge,
	subpath: "/node" | "/console",
	onServerMessage: (data: string | Uint8Array) => void,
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
					actorId: "machine-token:mtok_e2e",
					kind: "machine-token",
					scopes: ["ingress:device-control"],
					tokenId: "mtok_e2e",
				};
	const socket: PluginIngressSocket<unknown> = {
		close: (code = 1000, reason = "") => {
			void route.options.close?.(socket, code, reason);
		},
		id: `ws_${subpath.slice(1)}`,
		principal,
		requestUrl: `http://127.0.0.1/ws/plugins/device-control${subpath}`,
		send: (data) => {
			if (typeof data === "string") onServerMessage(data);
			else
				onServerMessage(data instanceof Uint8Array ? new Uint8Array(data) : new Uint8Array(data));
		},
		state: route.options.createInitialState?.(principal),
		subpath,
	};
	void route.options.open?.(socket, principal);
	return {
		close: () => socket.close(),
		send: (payload: string | Uint8Array) => void route.options.message(socket, payload),
	};
}

describe("cross-boundary Server <-> deviceControlPlugin <-> TSKB_EXT_FENCE_V1 E2E", () => {
	test("runs GoalRunner + DeviceGoalAdapter + real deviceControlPlugin RPCs + TSKB_EXT_FENCE_V1 binary frames with bit-exact Rust FNV-1a focusWindowHash and sendFastInput", async () => {
		expect(fnv1a64Hex("")).toBe("cbf29ce484222325");
		expect(fnv1a64Hex("foobar")).toBe("85944171f73967e8");
		expect(computeActiveAppFocusWindowHash(undefined)).toBe(fnv1a64Hex("none"));
		const expectedRustFocusHash = fnv1a64Hex("org.mozilla.firefox|win-42");
		expect(computeActiveAppFocusWindowHash(ACTIVE_APP)).toBe(expectedRustFocusHash);

		const rpc = new LocalRpcBridge();
		const mediaRecords: PluginMediaRecord[] = [];
		const ingress = new LocalIngressBridge({
			baseUrl: () => "http://127.0.0.1:19999",
			grantedPermissions: deviceControlManifest.permissions,
			pluginId: "device-control",
		});
		const pluginContext = createPluginContext({
			config: {
				allowRemoteShell: false,
				enabled: true,
				hostAdbEnabled: false,
				hostSshEnabled: false,
			},
			ingress,
			manifest: deviceControlManifest,
			media: {
				findById: async (id) => mediaRecords.find((m) => m.id === id),
				findBySha: async (sha) => mediaRecords.find((m) => m.sha256 === sha),
				readBytes: async () => new Uint8Array(),
				stageToTempFile: async () => {
					throw new Error("not needed");
				},
				store: async (input) => {
					const rec: PluginMediaRecord = {
						createdAt: new Date().toISOString(),
						durationMs: null,
						expiresAt: null,
						height: input.height ?? 1_080,
						id: `media_${mediaRecords.length + 1}`,
						kind: input.kind,
						mimeType: input.mimeType ?? "image/jpeg",
						sha256: `sha_${mediaRecords.length + 1}`,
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
		await deviceControlPlugin.setup(pluginContext);

		const receivedChunks: ActionChunk[] = [];
		const receivedBinaryFromGateway: Uint8Array[] = [];
		let nodeFrameSeq = 100;
		let welcomed = false;

		const nodeSocket = openIngressSocket(ingress, "/node", (data) => {
			if (data instanceof Uint8Array) {
				receivedBinaryFromGateway.push(data);
				return;
			}
			const msg = JSON.parse(data) as {
				payload?: { chunk?: ActionChunk; command?: string; targetId?: string };
				requestId?: string;
				type?: string;
			};
			if (msg.type === "host.welcome") {
				welcomed = true;
				return;
			}
			if (msg.type !== "host.command" || !msg.requestId || !msg.payload) return;

			if (msg.payload.command === "observe") {
				const seq = ++nodeFrameSeq;
				const candidate: CandidateElement = {
					bbox10k: [2_000, 3_000, 3_000, 3_600],
					id: "e001",
					label: `Review file ${seq}`,
					outputId: "DP-1",
					patchDhash64: `${String(seq).padStart(16, "b")}`.slice(0, 16),
					role: "push button",
					source: "atspi",
					suspectRiskTags: [],
				};
				const jpegBytes = new TextEncoder().encode(`FAKE_SOM_JPEG_FRAME_${seq}_${"Z".repeat(48)}`);
				const tskb = encodeTskbFrame({
					flags: packImageFlags(0, "image/jpeg"),
					kind: DeviceBinaryFrameKind.OBSERVE_BINARY,
					meta: {
						activeApp: ACTIVE_APP,
						candidates: [candidate],
						capturedAtMs: Date.now(),
						frameSeq: seq,
						outputFrame: {
							logicalInjectSize: { height: 1_080, width: 1_920 },
							outputId: "DP-1",
							physicalCaptureSize: { height: 1_080, width: 1_920 },
							scaleMilli: 1_000,
							topologyVersion: 1,
							transformRot: 0,
						},
						privacyRedactedRegions: 0,
						requestId: msg.requestId,
						resolution: { height: 1_080, width: 1_920 },
						somAnnotated: true,
						targetId: "linux:wayland-e2e",
					},
					payload: jpegBytes,
					seq,
					timestampUs: Date.now() * 1_000,
				});
				nodeSocket.send(tskb);
				return;
			}

			if (msg.payload.command === "act.chunk" && msg.payload.chunk !== undefined) {
				const chunk = msg.payload.chunk;
				receivedChunks.push(chunk);
				const focusMatches = chunk.expectedFocusWindowHash === expectedRustFocusHash;
				nodeSocket.send(
					JSON.stringify({
						ok: true,
						payload: focusMatches
							? {
									completedSteps: chunk.steps.length,
									latestFence: chunk.fence,
									ok: true,
									settledFrameSeq: nodeFrameSeq + 1,
									targetId: "linux:wayland-e2e",
									totalSteps: chunk.steps.length,
								}
							: {
									abortedReason: "FOCUS_WINDOW_DRIFT_ABORT",
									completedSteps: 0,
									detail: `hash mismatch: ${chunk.expectedFocusWindowHash}`,
									ok: false,
									targetId: "linux:wayland-e2e",
									totalSteps: chunk.steps.length,
								},
						requestId: msg.requestId,
						type: "node.result",
					}),
				);
			}
		});

		nodeSocket.send(
			JSON.stringify({
				agentBootNonce: BOOT_NONCE,
				binaryFrames: true,
				extensions: [TSKB_EXT_FENCE_V1],
				nodeId: "node-wayland-1",
				nodeName: "Wayland Workstation",
				protocolVersion: 2,
				targets: [
					{
						activeApp: ACTIVE_APP,
						capabilities: ["frame.capture", "ui.tree", "a11y", "pointer", "keyboard"],
						label: "Wayland DP-1",
						platform: "linux",
						resolution: { height: 1_080, width: 1_920 },
						targetId: "linux:wayland-e2e",
					},
				],
				type: "node.hello",
				version: "0.59.1",
				videoCodecs: ["jpeg", "h264"],
			}),
		);
		await waitFor(() => welcomed);

		const pluginHostStub = {
			invokeRpc: async (fullMethod: string, payload: unknown) => {
				const prefix = "device-control.";
				if (!fullMethod.startsWith(prefix)) throw new Error(`Unexpected RPC: ${fullMethod}`);
				return await rpc.invoke(fullMethod.slice(prefix.length), payload);
			},
		} as unknown as PluginHost;

		const wiredPort = createPluginDeviceGoalPort(() => pluginHostStub);

		const fastInputOut = await wiredPort.sendFastInput!({
			action: FastInputAction.pointer_move,
			fenceMeta: {
				fence: {
					agentBootNonce: BOOT_NONCE,
					devicePreemptSeq: 0,
					runnerRunEpoch: 3,
					topologyVersion: 1,
				},
				outputId: "DP-1",
				source: "agent_fast_path",
			},
			payload: { code: 0, deltaX: 0, deltaY: 0, modifiers: 0, xTenths: 2_500, yTenths: 3_300 },
			seq: 77,
			targetId: "linux:wayland-e2e",
		});
		expect(fastInputOut.ok).toBe(true);
		expect(receivedBinaryFromGateway.length).toBe(1);
		const decodedFrame = decodeTskbFrame(receivedBinaryFromGateway[0]!);
		expect(decodedFrame).not.toBeNull();
		expect(decodedFrame!.kind).toBe(DeviceBinaryFrameKind.FAST_INPUT);
		expect(decodedFrame!.seq).toBe(77);
		const fenceMeta = fastInputFenceMetaSchema.parse(
			JSON.parse(new TextDecoder().decode(decodedFrame!.metaBytes)),
		);
		expect(fenceMeta).toEqual({
			fence: {
				agentBootNonce: BOOT_NONCE,
				devicePreemptSeq: 0,
				runnerRunEpoch: 3,
				topologyVersion: 1,
			},
			outputId: "DP-1",
			source: "agent_fast_path",
		});
		expect(decodeFastInputPayload(decodedFrame!.payload)).toEqual({
			code: 0,
			deltaX: 0,
			deltaY: 0,
			modifiers: 0,
			xTenths: 2_500,
			yTenths: 3_300,
		});

		await withTestDb(async (db) => {
			let fastTurn = 0;
			const decisionClient = new GeminiDecisionClient({
				env: { GEMINI_API_KEY: "e2e-key" },
				fetch: async () => {
					fastTurn += 1;
					const choice = fastTurn === 1 ? "e001" : "sys:wait_500ms";
					const done = fastTurn >= 2 ? 0.96 : 0.05;
					return Response.json({
						answers: {
							q_action: { choice, confidence: 0.94, type: "choice" },
							q_done: { probabilities: { DONE: done, IN_PROGRESS: 1 - done }, type: "choice" },
							q_risk: { probabilities: { IRREVERSIBLE_RISK: 0.05, SAFE: 0.95 }, type: "choice" },
							q_stuck: { probabilities: { NORMAL: 0.96, STUCK_OR_MODAL: 0.04 }, type: "choice" },
						},
						usageMetadata: { promptTokenCount: 800 },
					});
				},
			});

			let plannerTurn = 0;
			const repo = new GoalRepository(() => db);
			const adapters = new GoalAdapterRegistry();
			adapters.register(new DeviceGoalAdapter(() => wiredPort, { decisionClient }));
			const notifier = new GoalNotifier({ port: { notifyParent: async () => {} }, repo });
			const runner = new GoalRunner({
				adapters,
				modelPort: {
					runGoalTurn: async () => {
						plannerTurn += 1;
						if (plannerTurn === 1) {
							return {
								text: `GOAL_FAST_SUBGOAL: ${JSON.stringify({
									completionCriteria: "Clicked Review file",
									estimatedDynamicSteps: 4,
									objective: "Click Review file button",
									outputId: "DP-1",
								})}`,
							};
						}
						return { text: "GOAL_DONE: Verified Review file via Fast-Path E2E" };
					},
				},
				notifier,
				repo,
			});
			const service = new GoalService({ adapters, notifier, repo, runner });

			const started = await service.startGoal(adminCaller, {
				adapterKind: "device",
				objective: "Review PR #300 on Wayland desktop",
				targetId: "linux:wayland-e2e",
			});
			await waitFor(() => repo.get(started.goalId)?.status === "completed");

			expect(plannerTurn).toBe(2);
			expect(fastTurn).toBe(2);
			expect(receivedChunks.length).toBe(1);
			expect(receivedChunks[0]!.expectedFocusWindowHash).toBe(expectedRustFocusHash);
			expect(receivedChunks[0]!.fence.agentBootNonce).toBe(BOOT_NONCE);

			await service.stop();
		});

		nodeSocket.close();
		await deviceControlPlugin.teardown?.(pluginContext);
	});
});
