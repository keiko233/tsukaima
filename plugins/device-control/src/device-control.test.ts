import { describe, expect, test } from "bun:test";
import type { ServerWebSocket } from "bun";
import type { DeviceObserveOptions } from "@tsukaima/contracts";
import {
	createPluginContext,
	LocalIngressBridge,
	LocalRpcBridge,
	type AuditEntry,
	type PluginContext,
	type PluginIngressPrincipal,
	type PluginIngressSocket,
	type PluginMediaRecord,
} from "@tsukaima/sdk";
import {
	DeviceNodeClient,
	MockDeviceDriver,
	TINY_PNG_BASE64,
} from "../../../tools/device-node/src/index.ts";
import {
	DEVICE_ACT_TOOL,
	DEVICE_AUTOPILOT_TOOL,
	DEVICE_LIST_TOOL,
	DEVICE_OBSERVE_TOOL,
	DEVICE_WATCH_TOOL,
	decodePngToRgba,
	deviceControlManifest,
	deviceControlPlugin,
	encodeRgbaToPng,
} from "./index.ts";

interface Harness {
	readonly audits: AuditEntry[];
	readonly cleanup: () => Promise<void>;
	readonly context: PluginContext;
	readonly endpoint: string;
	readonly mediaRecords: PluginMediaRecord[];
	readonly rpc: LocalRpcBridge;
}

interface TestHostSocketState {
	adapter?: PluginIngressSocket<unknown>;
	readonly principal: PluginIngressPrincipal;
}

async function createControlPlaneHarness(
	rawSettings: Record<string, unknown> = {},
): Promise<Harness> {
	const pluginId = "device-control";
	const rpc = new LocalRpcBridge();
	const audits: AuditEntry[] = [];
	const mediaRecords: PluginMediaRecord[] = [];

	const settings = {
		yieldCooldownMs: 2_500,
		...rawSettings,
	};

	let baseUrl = "http://127.0.0.1:0";
	const ingress = new LocalIngressBridge({
		baseUrl: () => baseUrl,
		grantedPermissions: deviceControlManifest.permissions,
		pluginId,
	});

	const hostServer = Bun.serve<TestHostSocketState>({
		fetch(request, server) {
			const url = new URL(request.url);
			const wsPrefix = `/ws/plugins/${pluginId}`;
			if (url.pathname.startsWith(wsPrefix)) {
				const subpath = (url.pathname.slice(wsPrefix.length) || "/") as `/${string}`;
				const route = ingress.matchWebSocket(subpath);
				if (route === undefined) return new Response("Not found", { status: 404 });
				const authHeader = request.headers.get("authorization");
				const queryTok = url.searchParams.get("access_token");
				const token = authHeader?.startsWith("Bearer ")
					? authHeader.slice(7).trim()
					: (queryTok ?? undefined);
				if (token !== "secret-edge-token") {
					return new Response("Unauthorized", { status: 401 });
				}
				const principal: PluginIngressPrincipal = {
					actorId: "machine-token:mtok_test:edge",
					kind: "machine-token",
					scopes: [`ingress:${pluginId}`],
					tokenId: "mtok_test",
				};
				if (server.upgrade(request, { data: { principal } })) return undefined;
				return new Response("Upgrade required", { status: 426 });
			}
			return new Response("Not found", { status: 404 });
		},
		hostname: "127.0.0.1",
		port: 0,
		websocket: {
			close(ws: ServerWebSocket<TestHostSocketState>, code: number, reason: string) {
				const route = ingress.matchWebSocket("/node");
				if (ws.data.adapter !== undefined) {
					void route?.options.close?.(ws.data.adapter, code, reason);
				}
			},
			message(ws: ServerWebSocket<TestHostSocketState>, raw: string | Buffer) {
				const route = ingress.matchWebSocket("/node");
				if (ws.data.adapter !== undefined) {
					const payload = typeof raw === "string" ? raw : new Uint8Array(raw);
					void route?.options.message(ws.data.adapter, payload);
				}
			},
			open(ws: ServerWebSocket<TestHostSocketState>) {
				const route = ingress.matchWebSocket("/node");
				if (route === undefined) {
					ws.close(1008, "no_route");
					return;
				}
				const adapter: PluginIngressSocket<unknown> = {
					close: (code, reason) => ws.close(code, reason),
					id: "pws_test",
					principal: ws.data.principal,
					requestUrl: `${baseUrl}/ws/plugins/${pluginId}/node`,
					send: (data) => {
						ws.send(data);
					},
					state: route.options.createInitialState?.(ws.data.principal),
					subpath: "/node",
				};
				ws.data.adapter = adapter;
				void route.options.open?.(adapter, ws.data.principal);
			},
		},
	});
	baseUrl = `http://127.0.0.1:${hostServer.port}`;

	const context = createPluginContext({
		audit: {
			async record(entry) {
				audits.push(entry);
			},
		},
		ingress,
		manifest: deviceControlManifest,
		media: {
			async findById(id) {
				return mediaRecords.find((item) => item.id === id);
			},
			async findBySha(sha) {
				return mediaRecords.find((item) => item.sha256 === sha);
			},
			async readBytes() {
				return new Uint8Array(Buffer.from(TINY_PNG_BASE64, "base64"));
			},
			async stageToTempFile() {
				throw new Error("not implemented");
			},
			async store(input) {
				const rec: PluginMediaRecord = {
					createdAt: new Date().toISOString(),
					durationMs: null,
					expiresAt: null,
					height: input.height ?? 1080,
					id: `media-${mediaRecords.length + 1}`,
					kind: input.kind,
					...(input.metadata === undefined ? {} : { metadata: input.metadata }),
					mimeType: input.mimeType ?? "image/png",
					sha256: "deadbeef",
					sizeBytes: input.bytes.byteLength,
					source: input.source ?? "generated",
					width: input.width ?? 1920,
				};
				mediaRecords.push(rec);
				return rec;
			},
		},
		pluginId,
		rpc,
		settings: {
			async get() {
				return settings;
			},
			onChange() {
				return () => {};
			},
		},
	});

	await deviceControlPlugin.setup?.(context);
	const snap = (await rpc.invoke("snapshot", {})) as {
		readonly listenEndpoint: string | null;
	};
	if (snap.listenEndpoint === null) {
		throw new Error("expected gateway listenEndpoint to be active");
	}

	return {
		audits,
		async cleanup() {
			await deviceControlPlugin.teardown?.(context);
			hostServer.stop(true);
		},
		context,
		endpoint: snap.listenEndpoint,
		mediaRecords,
		rpc,
	};
}

function parseToolJson(result: {
	readonly content: readonly { readonly text: string }[];
}): unknown {
	return JSON.parse(result.content[0]?.text ?? "{}");
}

function makeSolidPngBase64(
	width: number,
	height: number,
	rgb: readonly [number, number, number],
): string {
	const data = new Uint8Array(width * height * 4);
	for (let index = 0; index < data.byteLength; index += 4) {
		data[index] = rgb[0];
		data[index + 1] = rgb[1];
		data[index + 2] = rgb[2];
		data[index + 3] = 255;
	}
	return Buffer.from(encodeRgbaToPng({ data, height, width })).toString("base64");
}

describe("plugins/device-control <-> tools/device-node end-to-end", () => {
	test("rejects unauthorized WebSocket upgrade with 401 before accepting valid edge node token", async () => {
		const harness = await createControlPlaneHarness();
		try {
			const httpUrl = harness.endpoint.replace(/^ws:/u, "http:");
			const unauthorized = await fetch(httpUrl);
			expect(unauthorized.status).toBe(401);

			const badClient = new DeviceNodeClient({
				authToken: "wrong-token",
				drivers: [new MockDeviceDriver()],
				gatewayUrl: harness.endpoint,
				nodeId: "node-bad",
			});
			await expect(badClient.connect()).rejects.toThrow();

			const goodDriver = new MockDeviceDriver();
			const goodClient = new DeviceNodeClient({
				authToken: "secret-edge-token",
				drivers: [goodDriver],
				gatewayUrl: harness.endpoint,
				nodeId: "node-gtx1080",
				nodeName: "GTX 1080 Workstation",
			});
			await goodClient.connect();
			try {
				const listOut = await harness.context.tools.invoke(
					DEVICE_LIST_TOOL,
					{},
					{ chatKind: "webui", isAdmin: true },
				);
				expect(listOut.ok).toBe(true);
				if (!listOut.ok) return;
				const body = parseToolJson(listOut.result) as {
					readonly targets: readonly { readonly targetId: string }[];
				};
				expect(body.targets.map((t) => t.targetId)).toEqual(["virtual:arknights-tablet"]);
			} finally {
				await goodClient.close();
			}
		} finally {
			await harness.cleanup();
		}
	});

	test("ingests observed frames into MediaStore, resolves #ref clicks, and aborts micro-macros on assert_text mismatch", async () => {
		const harness = await createControlPlaneHarness();
		const driver = new MockDeviceDriver();
		const client = new DeviceNodeClient({
			authToken: "secret-edge-token",
			drivers: [driver],
			gatewayUrl: harness.endpoint,
			nodeId: "node-1",
		});
		await client.connect();
		try {
			const obsCall = await harness.context.tools.invoke(
				DEVICE_OBSERVE_TOOL,
				{ targetId: "virtual:arknights-tablet" },
				{ chatKind: "webui", isAdmin: true },
			);
			expect(obsCall.ok).toBe(true);
			if (!obsCall.ok) return;
			expect(harness.mediaRecords).toHaveLength(1);
			expect(obsCall.result.content[0]?.text).toContain("[image mediaId=media-1]");
			expect(obsCall.result.content[0]?.text).toContain('[#1 button "Start Action" (860,885)');
			expect(obsCall.result.images).toHaveLength(1);

			// Click #1 by targetRef and assert an absent string to verify mid-macro abort!
			const actCall = await harness.context.tools.invoke(
				DEVICE_ACT_TOOL,
				{
					settleMs: 0,
					steps: [
						{ action: "tap", kind: "touch", targetRef: "#1" },
						{ kind: "assert_text", textContains: "Mission Accomplished" },
						{ action: "tap", kind: "touch", x: 100, y: 100 },
					],
				},
				{ chatKind: "webui", isAdmin: true },
			);
			expect(actCall.ok).toBe(true);
			if (!actCall.ok) return;
			const actResult = parseToolJson(actCall.result) as {
				readonly abortedReason?: string;
				readonly completedSteps: number;
				readonly ok: boolean;
			};
			expect(actResult.ok).toBe(false);
			expect(actResult.completedSteps).toBe(1);
			expect(actResult.abortedReason).toBe("assert_text_failed:Mission Accomplished");
			// Step 1 resolved #1 -> center (860, 885); Step 3 never executed!
			expect(driver.executedSteps).toHaveLength(1);
			expect(driver.executedSteps[0]?.step).toEqual(
				expect.objectContaining({ action: "tap", kind: "touch", targetRef: "#1", x: 860, y: 885 }),
			);
		} finally {
			await client.close();
			await harness.cleanup();
		}
	});

	test("enforces sensitive app blocklist, group admin gating, workspace surface denial, and Human-First Yield cooldown", async () => {
		const harness = await createControlPlaneHarness();
		const driver = new MockDeviceDriver();
		const client = new DeviceNodeClient({
			authToken: "secret-edge-token",
			drivers: [driver],
			gatewayUrl: harness.endpoint,
			nodeId: "node-safety",
			yieldCooldownMs: 2_500,
		});
		await client.connect();
		try {
			// 1. Group non-admin caller denied
			const nonAdmin = await harness.context.tools.invoke(
				DEVICE_ACT_TOOL,
				{ steps: [{ action: "tap", kind: "touch", x: 500, y: 500 }] },
				{ chatKind: "group", isAdmin: false, senderPlatformId: "user-99" },
			);
			expect(nonAdmin.ok).toBe(true);
			if (nonAdmin.ok) {
				expect(parseToolJson(nonAdmin.result)).toEqual(
					expect.objectContaining({ error: "admin_required" }),
				);
			}

			// 2. Workspace coding surface denied
			const workspaceCaller = await harness.context.tools.invoke(
				DEVICE_ACT_TOOL,
				{ steps: [{ action: "tap", kind: "touch", x: 500, y: 500 }] },
				{ chatKind: "workspace", isAdmin: true },
			);
			if (workspaceCaller.ok) {
				expect(parseToolJson(workspaceCaller.result)).toEqual(
					expect.objectContaining({ error: "surface_denied" }),
				);
			}

			// 3. Blocked system launch intent (1Password)
			const blockedLaunch = await harness.context.tools.invoke(
				DEVICE_ACT_TOOL,
				{ steps: [{ action: "launch_app", kind: "system", target: "com.agilebits.1password" }] },
				{ chatKind: "webui", isAdmin: true },
			);
			if (blockedLaunch.ok) {
				expect(parseToolJson(blockedLaunch.result)).toEqual(
					expect.objectContaining({ detail: "1password", error: "blocked_sensitive_app" }),
				);
			}

			// 4. Human-First Yield: physical mouse intervention aborts macro and locks target during cooldown
			driver.triggerHumanIntervention("virtual:arknights-tablet", "physical_mouse_override");
			const yielded = await harness.context.tools.invoke(
				DEVICE_ACT_TOOL,
				{ settleMs: 0, steps: [{ action: "tap", kind: "touch", x: 500, y: 500 }] },
				{ chatKind: "webui", isAdmin: true },
			);
			if (yielded.ok) {
				expect(parseToolJson(yielded.result)).toEqual(
					expect.objectContaining({
						abortedReason: "human_intervened:physical_mouse_override",
						completedSteps: 0,
						ok: false,
					}),
				);
			}
			await Bun.sleep(40);
			const duringCooldown = await harness.context.tools.invoke(
				DEVICE_ACT_TOOL,
				{ settleMs: 0, steps: [{ action: "tap", kind: "touch", x: 500, y: 500 }] },
				{ chatKind: "webui", isAdmin: true },
			);
			if (duringCooldown.ok) {
				expect(parseToolJson(duringCooldown.result)).toEqual(
					expect.objectContaining({ error: "human_input_yield_active" }),
				);
			}
			expect(harness.audits.some((a) => a.result === "denied")).toBe(true);
		} finally {
			await client.close();
			await harness.cleanup();
		}
	});

	test("executes a continuous path gesture in one act step and fences it like drag", async () => {
		const harness = await createControlPlaneHarness();
		const driver = new MockDeviceDriver();
		const client = new DeviceNodeClient({
			authToken: "secret-edge-token",
			drivers: [driver],
			gatewayUrl: harness.endpoint,
			nodeId: "node-path",
			yieldCooldownMs: 2_500,
		});
		await client.connect();
		const pathStep = {
			action: "path" as const,
			durationMs: 140,
			kind: "touch" as const,
			waypoints: [
				{ holdMs: 80, x: 120, y: 860 },
				{ holdMs: 120, x: 520, y: 430 },
				{ x: 690, y: 360 },
			],
		};
		try {
			const workspaceCall = await harness.context.tools.invoke(
				DEVICE_ACT_TOOL,
				{ settleMs: 0, steps: [pathStep] },
				{ chatKind: "workspace", isAdmin: true },
			);
			expect(workspaceCall.ok).toBe(true);
			if (workspaceCall.ok) {
				expect(parseToolJson(workspaceCall.result)).toEqual(
					expect.objectContaining({ error: "surface_denied" }),
				);
			}
			expect(driver.executedSteps).toHaveLength(0);

			const actCall = await harness.context.tools.invoke(
				DEVICE_ACT_TOOL,
				{ settleMs: 0, steps: [pathStep] },
				{ chatKind: "webui", isAdmin: true },
			);
			expect(actCall.ok).toBe(true);
			if (actCall.ok) {
				expect(parseToolJson(actCall.result)).toEqual(
					expect.objectContaining({ completedSteps: 1, ok: true, totalSteps: 1 }),
				);
			}
			expect(driver.executedSteps).toHaveLength(1);
			expect(driver.executedSteps[0]?.step).toEqual(pathStep);

			driver.triggerHumanIntervention("virtual:arknights-tablet", "physical_mouse_override");
			const yielded = await harness.context.tools.invoke(
				DEVICE_ACT_TOOL,
				{ settleMs: 0, steps: [pathStep] },
				{ chatKind: "webui", isAdmin: true },
			);
			expect(yielded.ok).toBe(true);
			if (yielded.ok) {
				expect(parseToolJson(yielded.result)).toEqual(
					expect.objectContaining({
						abortedReason: "human_intervened:physical_mouse_override",
						completedSteps: 0,
						ok: false,
					}),
				);
			}
		} finally {
			await client.close();
			await harness.cleanup();
		}

		const blockedHarness = await createControlPlaneHarness({ blockedAppPatterns: "1password" });
		const blockedDriver = new MockDeviceDriver([
			{
				activeApp: { packageName: "com.agilebits.1password", title: "1Password" },
				label: "Synthetic Blocked App Target",
				platform: "android",
				resolution: { height: 1080, width: 1920 },
				targetId: "virtual:blocked-path-target",
				uiNodes: [],
			},
		]);
		const blockedClient = new DeviceNodeClient({
			authToken: "secret-edge-token",
			drivers: [blockedDriver],
			gatewayUrl: blockedHarness.endpoint,
			nodeId: "node-path-blocked",
		});
		await blockedClient.connect();
		try {
			const blocked = await blockedHarness.context.tools.invoke(
				DEVICE_ACT_TOOL,
				{ settleMs: 0, steps: [pathStep], targetId: "virtual:blocked-path-target" },
				{ chatKind: "webui", isAdmin: true },
			);
			expect(blocked.ok).toBe(true);
			if (blocked.ok) {
				expect(parseToolJson(blocked.result)).toEqual(
					expect.objectContaining({ detail: "1password", error: "blocked_sensitive_app" }),
				);
			}
			expect(blockedDriver.executedSteps).toHaveLength(0);
		} finally {
			await blockedClient.close();
			await blockedHarness.cleanup();
		}
	});

	test("pushes zero-token edge watcher triggers into turnContext and runs local VLA autopilot + emergency kill-switch", async () => {
		let vlaCalls = 0;
		const vlaServer = Bun.serve({
			fetch() {
				vlaCalls += 1;
				return Response.json({
					choices: [
						{
							message: {
								content: JSON.stringify({
									done: false,
									steps: [
										{
											buttons: ["A"],
											kind: "gamepad",
											leftStick: { x: 0, y: 1 },
										},
									],
									summary: `frame-${vlaCalls}`,
								}),
							},
						},
					],
				});
			},
			hostname: "127.0.0.1",
			port: 0,
		});

		const harness = await createControlPlaneHarness();
		const driver = new MockDeviceDriver();
		const client = new DeviceNodeClient({
			authToken: "secret-edge-token",
			defaultVlaBackendUrl: `http://127.0.0.1:${vlaServer.port}/v1/chat/completions`,
			drivers: [driver],
			gatewayUrl: harness.endpoint,
			nodeId: "node-vla",
		});
		await client.connect();
		try {
			// 1. Register a fast 200ms zero-token watcher for "Enemy Boss Appeared"
			const addWatch = await harness.context.tools.invoke(
				DEVICE_WATCH_TOOL,
				{
					action: "add",
					condition: { kind: "text_match", pattern: "Enemy Boss Appeared" },
					intervalMs: 200,
					once: true,
				},
				{ chatKind: "webui", conversationId: "conv-pve", isAdmin: true },
			);
			expect(addWatch.ok).toBe(true);

			driver.setTargetState("virtual:arknights-tablet", {
				uiNodes: [
					{
						bounds: { height: 60, width: 400, x: 300, y: 80 },
						interactive: false,
						label: "Warning: Enemy Boss Appeared!",
						ref: "#1",
						role: "text",
					},
				],
			});
			await Bun.sleep(320);

			const turnHint = (await harness.rpc.invoke("turnContext", {})) as {
				readonly text: string | null;
			};
			expect(turnHint.text).toContain("watcher.triggered");
			expect(turnHint.text).toContain("Enemy Boss Appeared");

			// 2. Start local VLA autopilot loop at 20 Hz, let it run several ticks, then hit emergency_stop
			const startAuto = await harness.context.tools.invoke(
				DEVICE_AUTOPILOT_TOOL,
				{
					action: "start",
					fps: 20,
					goal: "Navigate corridor and jump over obstacle",
					maxDurationMs: 10_000,
				},
				{ chatKind: "webui", isAdmin: true },
			);
			expect(startAuto.ok).toBe(true);
			await Bun.sleep(180);
			expect(vlaCalls).toBeGreaterThanOrEqual(2);
			expect(driver.executedSteps.some((entry) => entry.step.kind === "gamepad")).toBe(true);

			const killRes = await harness.context.tools.invoke(
				DEVICE_AUTOPILOT_TOOL,
				{ action: "emergency_stop" },
				{ chatKind: "webui", isAdmin: true },
			);
			expect(killRes.ok).toBe(true);
			await Bun.sleep(60);
			const callsAtStop = vlaCalls;
			await Bun.sleep(120);
			expect(vlaCalls).toBe(callsAtStop);
			expect(driver.releasedCount).toBeGreaterThanOrEqual(1);
		} finally {
			await client.close();
			await harness.cleanup();
			vlaServer.stop(true);
		}
	});

	test("applies ROI zoom server-side and reports global coordinates when the edge driver ignores roi", async () => {
		const harness = await createControlPlaneHarness();
		const targetId = "android:test-roi";
		const driver = new MockDeviceDriver([
			{
				activeApp: { packageName: "com.example.game", title: "Example Game" },
				frameBase64: makeSolidPngBase64(320, 180, [20, 24, 34]),
				label: "Example Game Target",
				platform: "android",
				resolution: { height: 180, width: 320 },
				targetId,
				uiNodes: [],
			},
		]);
		const observeOptions: DeviceObserveOptions[] = [];
		const origObserve = driver.observe.bind(driver);
		driver.observe = async (options) => {
			observeOptions.push(options);
			const observation = await origObserve(options);
			if (observation.frame === undefined) return observation;
			return { ...observation, frame: { ...observation.frame, somAnnotated: false } };
		};
		const client = new DeviceNodeClient({
			authToken: "secret-edge-token",
			drivers: [driver],
			gatewayUrl: harness.endpoint,
			nodeId: "node-roi",
		});
		await client.connect();
		try {
			const roi = { height: 500, width: 500, x: 250, y: 250 };
			const result = await harness.context.tools.invoke(
				DEVICE_OBSERVE_TOOL,
				{ includeUiTree: false, roi, somGrid: true, targetId },
				{ chatKind: "webui", isAdmin: true },
			);
			expect(result.ok).toBe(true);
			if (!result.ok) return;
			expect(observeOptions[0]?.roi).toEqual(roi);
			const text = result.result.content[0]?.text ?? "";
			expect(text).toContain("ROI zoom: global x=250..750, y=250..750");
			expect(text).toContain(
				"Coordinates: normalized [0, 1000] x [0, 1000] matching the SoM grid numbers on the image (never use raw image pixel dimensions as coordinates; pass roi to device_observe to zoom into small targets).",
			);
			expect(result.result.images?.[0]?.mimeType).toBe("image/jpeg");
			expect(harness.mediaRecords).toHaveLength(1);
			expect(harness.mediaRecords[0]?.width).toBe(160);
			expect(harness.mediaRecords[0]?.height).toBe(90);
			expect(harness.mediaRecords[0]?.metadata).toEqual(
				expect.objectContaining({ somAnnotated: true }),
			);
		} finally {
			await client.close();
			await harness.cleanup();
		}
	});

	test("records last action trail, falls back to a fresh observe after a frame-less observeAfter, and overlays goalObserve", async () => {
		const harness = await createControlPlaneHarness();
		const targetId = "android:test-trail";
		const driver = new MockDeviceDriver([
			{
				activeApp: { packageName: "com.example.game", title: "Example Game" },
				frameBase64: makeSolidPngBase64(320, 180, [20, 24, 34]),
				label: "Example Game Target",
				platform: "android",
				resolution: { height: 180, width: 320 },
				targetId,
				uiNodes: [],
			},
		]);
		const observeOptions: DeviceObserveOptions[] = [];
		let dropFrameOnce = false;
		const origObserve = driver.observe.bind(driver);
		driver.observe = async (options) => {
			observeOptions.push(options);
			const observation = await origObserve(options);
			if (!dropFrameOnce) return observation;
			dropFrameOnce = false;
			const { frame: _dropped, ...rest } = observation;
			return { ...rest, frameUnavailableReason: "legacy_driver_no_frame" };
		};
		const client = new DeviceNodeClient({
			authToken: "secret-edge-token",
			drivers: [driver],
			gatewayUrl: harness.endpoint,
			nodeId: "node-trail",
		});
		await client.connect();
		try {
			dropFrameOnce = true;
			const actResult = await harness.context.tools.invoke(
				DEVICE_ACT_TOOL,
				{
					observeAfter: true,
					settleMs: 0,
					steps: [{ action: "tap", kind: "touch", x: 500, y: 500 }],
					targetId,
				},
				{ chatKind: "webui", isAdmin: true },
			);
			expect(actResult.ok).toBe(true);
			if (!actResult.ok) return;
			expect(observeOptions).toHaveLength(2);
			expect(observeOptions[0]).toEqual(
				expect.objectContaining({ includeFrame: true, includeUiTree: true }),
			);
			expect(observeOptions[1]).toEqual(
				expect.objectContaining({
					includeFrame: true,
					includeUiTree: true,
					maxUiNodes: 80,
					somGrid: true,
					targetId,
				}),
			);
			const text = actResult.result.content[0]?.text ?? "";
			expect(text).toContain('"ok":true');
			expect(text).toContain(
				"Coordinates: normalized [0, 1000] x [0, 1000] matching the SoM grid numbers on the image (never use raw image pixel dimensions as coordinates; pass roi to device_observe to zoom into small targets).",
			);
			const image = actResult.result.images?.[0];
			expect(image?.mimeType).toBe("image/png");
			const surface = decodePngToRgba(new Uint8Array(Buffer.from(image?.data ?? "", "base64")));
			expect(surface).toBeDefined();
			if (surface !== undefined) {
				expect(surface.width).toBe(320);
				expect(surface.height).toBe(180);
				const index = (90 * surface.width + 165) * 4;
				expect(surface.data[index]).toBeGreaterThan(200);
				expect(surface.data[index + 1]).toBeGreaterThan(100);
				expect(surface.data[index + 2]).toBeLessThan(60);
			}

			const goalObservation = (await harness.rpc.invoke("goalObserve", { targetId })) as {
				readonly frame?: { readonly base64Data: string; readonly mimeType: string };
			};
			expect(goalObservation.frame?.mimeType).toBe("image/png");
			const goalSurface = decodePngToRgba(
				new Uint8Array(Buffer.from(goalObservation.frame?.base64Data ?? "", "base64")),
			);
			expect(goalSurface).toBeDefined();
			if (goalSurface !== undefined) {
				const index = (90 * goalSurface.width + 165) * 4;
				expect(goalSurface.data[index]).toBeGreaterThan(200);
				expect(goalSurface.data[index + 1]).toBeGreaterThan(100);
				expect(goalSurface.data[index + 2]).toBeLessThan(60);
			}
		} finally {
			await client.close();
			await harness.cleanup();
		}
	});
});
