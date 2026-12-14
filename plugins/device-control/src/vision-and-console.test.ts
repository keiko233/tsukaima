import { describe, expect, test } from "bun:test";
import type { ServerWebSocket } from "bun";
import {
	decodeDeviceConsoleBinaryFrame,
	type DeviceConsoleServerMessage,
} from "@tsukaima/contracts";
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
import { DeviceNodeClient, MockDeviceDriver } from "../../../tools/device-node/src/index.ts";
import {
	decodePngToRgba,
	DEVICE_ACT_TOOL,
	DEVICE_OBSERVE_TOOL,
	DeviceGatewayService,
	deviceControlManifest,
	deviceControlPlugin,
	parseDeviceControlConfig,
	encodeRgbaToPng,
	renderSomAndScaleFrame,
} from "./index.ts";

function makeSolidPngBase64(
	width: number,
	height: number,
	rgb: readonly [number, number, number],
): string {
	const data = new Uint8Array(width * height * 4);
	for (let i = 0; i < data.byteLength; i += 4) {
		data[i] = rgb[0];
		data[i + 1] = rgb[1];
		data[i + 2] = rgb[2];
		data[i + 3] = 255;
	}
	return Buffer.from(encodeRgbaToPng({ data, height, width })).toString("base64");
}

interface TestSocketData {
	adapter?: PluginIngressSocket<unknown>;
	readonly principal: PluginIngressPrincipal;
	readonly subpath: `/${string}`;
}

interface ConsoleTestHarness {
	readonly audits: AuditEntry[];
	readonly baseUrl: string;
	readonly cleanup: () => Promise<void>;
	readonly context: PluginContext;
	readonly mediaRecords: PluginMediaRecord[];
	readonly nodeEndpoint: string;
	readonly rpc: LocalRpcBridge;
	readonly statusEmissions: readonly unknown[];
}

async function createConsoleHarness(): Promise<ConsoleTestHarness> {
	const pluginId = "device-control";
	const rpc = new LocalRpcBridge();
	const audits: AuditEntry[] = [];
	const mediaRecords: PluginMediaRecord[] = [];
	const statusEmissions: unknown[] = [];
	let baseUrl = "http://127.0.0.1:0";

	const ingress = new LocalIngressBridge({
		baseUrl: () => baseUrl,
		grantedPermissions: deviceControlManifest.permissions,
		pluginId,
	});

	const hostServer = Bun.serve<TestSocketData>({
		async fetch(request, server) {
			const url = new URL(request.url);
			const httpPrefix = `/api/plugins/${pluginId}`;
			const wsPrefix = `/ws/plugins/${pluginId}`;

			if (url.pathname.startsWith(httpPrefix)) {
				const subpath = (url.pathname.slice(httpPrefix.length) || "/") as `/${string}`;
				const route = ingress.matchHttp(subpath);
				if (route === undefined) return new Response("Not found", { status: 404 });
				if (route.options.auth.mode === "admin") {
					const cookie = request.headers.get("cookie") ?? "";
					if (!cookie.includes("admin_session=valid")) {
						return new Response("Unauthorized", { status: 401 });
					}
					const principal: PluginIngressPrincipal = {
						actorId: "user:keiko",
						kind: "admin-session",
						scopes: ["*"],
						userId: "u_keiko",
						username: "keiko",
					};
					return await route.options.handler(request, {
						pluginId,
						principal,
						subpath,
					});
				}
			}

			if (url.pathname.startsWith(wsPrefix)) {
				const subpath = (url.pathname.slice(wsPrefix.length) || "/") as `/${string}`;
				const route = ingress.matchWebSocket(subpath);
				if (route === undefined) return new Response("Not found", { status: 404 });

				if (route.options.auth.mode === "admin") {
					const cookie = request.headers.get("cookie") ?? "";
					const queryAdmin = url.searchParams.get("test_admin");
					if (!cookie.includes("admin_session=valid") && queryAdmin !== "1") {
						return new Response("Unauthorized", { status: 401 });
					}
					const principal: PluginIngressPrincipal = {
						actorId: "user:keiko",
						kind: "admin-session",
						scopes: ["*"],
						userId: "u_keiko",
						username: "keiko",
					};
					if (server.upgrade(request, { data: { principal, subpath } })) return undefined;
					return new Response("Upgrade required", { status: 426 });
				}

				const authHeader = request.headers.get("authorization");
				const token = authHeader?.startsWith("Bearer ") ? authHeader.slice(7).trim() : undefined;
				if (token !== "secret-edge-token") {
					return new Response("Unauthorized", { status: 401 });
				}
				const principal: PluginIngressPrincipal = {
					actorId: "machine-token:mtok_edge",
					kind: "machine-token",
					scopes: [`ingress:${pluginId}`],
					tokenId: "mtok_edge",
				};
				if (server.upgrade(request, { data: { principal, subpath } })) return undefined;
				return new Response("Upgrade required", { status: 426 });
			}

			return new Response("Not found", { status: 404 });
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
				return new Uint8Array();
			},
			async store(input) {
				const rec: PluginMediaRecord = {
					createdAt: new Date().toISOString(),
					durationMs: null,
					expiresAt: null,
					height: input.height ?? 720,
					id: `media-${mediaRecords.length + 1}`,
					kind: input.kind,
					...(input.metadata === undefined ? {} : { metadata: input.metadata }),
					mimeType: input.mimeType ?? "image/png",
					sha256: "deadbeef",
					sizeBytes: input.bytes.byteLength,
					source: input.source ?? "generated",
					width: input.width ?? 1280,
				};
				mediaRecords.push(rec);
				return rec;
			},
		},
		onStatus: (status) => {
			statusEmissions.push(status);
		},
		pluginId,
		rpc,
		settings: {
			async get() {
				return {
					hostAdbEnabled: false,
					hostSshEnabled: false,
					yieldCooldownMs: 3_000,
				};
			},
			onChange() {
				return () => {};
			},
		},
	});

	await deviceControlPlugin.setup?.(context);
	const snap = (await rpc.invoke("snapshot", {})) as { readonly listenEndpoint: string | null };
	if (snap.listenEndpoint === null) throw new Error("expected active listenEndpoint");

	return {
		audits,
		baseUrl,
		async cleanup() {
			await deviceControlPlugin.teardown?.(context);
			hostServer.stop(true);
		},
		context,
		statusEmissions,
		mediaRecords,
		nodeEndpoint: snap.listenEndpoint,
		rpc,
	};
}

describe("Set-of-Mark renderer, DeviceFrameHub single-flight cache, and live takeover console", () => {
	test("downscales high-res PNG frames and overlays [0..1000] Set-of-Mark grid & #ref bounding boxes", () => {
		const rawB64 = makeSolidPngBase64(1920, 1080, [20, 24, 34]);
		const rawBytes = new Uint8Array(Buffer.from(rawB64, "base64"));

		const rendered = renderSomAndScaleFrame({
			bytes: rawBytes,
			maxWidth: 1280,
			mimeType: "image/png",
			somGrid: true,
			uiNodes: [
				{
					bounds: { height: 150, width: 200, x: 750, y: 800 },
					enabled: true,
					interactive: true,
					label: "Start Action",
					ref: "#1",
					role: "button",
				},
			],
		});

		expect(rendered.somAnnotated).toBe(true);
		expect(rendered.width).toBe(1280);
		expect(rendered.height).toBe(720);

		const surface = decodePngToRgba(rendered.bytes);
		expect(surface).toBeDefined();
		if (surface === undefined) return;
		expect(surface.width).toBe(1280);
		expect(surface.height).toBe(720);

		// Verify dashed 200-tick vertical grid line altered pixel at x = round(0.2 * 1280) = 256, y = 2
		const gridIdx = (2 * surface.width + 256) * 4;
		expect(surface.data[gridIdx]).not.toBe(20);

		// Verify #1 emerald bounding box altered top-left border pixel at (960, 576)
		const boxIdx = (576 * surface.width + 960) * 4;
		expect(surface.data[boxIdx + 1]).toBeGreaterThan(100);
	});

	test("coalesces concurrent preview frame requests, streams binary WS console frames, and enforces Human-First Yield takeover lease", async () => {
		const harness = await createConsoleHarness();
		const frame320x180 = makeSolidPngBase64(320, 180, [30, 41, 59]);
		const baseDriver = new MockDeviceDriver([
			{
				activeApp: {
					packageName: "com.hypergryph.arknights",
					title: "Waydroid - Arknights",
				},
				frameBase64: frame320x180,
				label: "Waydroid @ Homelab",
				platform: "android",
				resolution: { height: 720, width: 1280 },
				targetId: "android:homelab:192.168.240.112:5555",
				uiNodes: [
					{
						bounds: { height: 120, width: 200, x: 700, y: 800 },
						enabled: true,
						interactive: true,
						label: "Deploy",
						ref: "#1",
						role: "button",
					},
				],
			},
		]);

		let observeCount = 0;
		const origObserve = baseDriver.observe.bind(baseDriver);
		baseDriver.observe = async (opts) => {
			observeCount += 1;
			await Bun.sleep(25);
			return await origObserve(opts);
		};

		const client = new DeviceNodeClient({
			authToken: "secret-edge-token",
			drivers: [baseDriver],
			gatewayUrl: harness.nodeEndpoint,
			nodeId: "node-homelab",
		});
		await client.connect();

		try {
			const targetId = "android:homelab:192.168.240.112:5555";

			// 1. Unauthenticated HTTP /frame returns 401
			const unauthRes = await fetch(
				`${harness.baseUrl}/api/plugins/device-control/frame?targetId=${encodeURIComponent(targetId)}`,
			);
			expect(unauthRes.status).toBe(401);

			// 2. Five concurrent HTTP /frame thumbnail requests coalesce into a single edge observe() call
			const responses = await Promise.all(
				Array.from({ length: 5 }, (_, idx) =>
					fetch(
						`${harness.baseUrl}/api/plugins/device-control/frame?targetId=${encodeURIComponent(targetId)}&maxWidth=${idx % 2 === 0 ? 640 : 320}&som=0`,
						{ headers: { Cookie: "admin_session=valid" } },
					),
				),
			);
			for (const res of responses) {
				expect(res.status).toBe(200);
				expect(res.headers.get("content-type")).toBe("image/png");
				expect(res.headers.get("cache-control")).toContain("no-store");
			}
			expect(observeCount).toBe(1);

			// Requesting SoM overlay triggers UI-tree-enriched variant rendering
			const somRes = await fetch(
				`${harness.baseUrl}/api/plugins/device-control/frame?targetId=${encodeURIComponent(targetId)}&maxWidth=640&som=1`,
				{ headers: { Cookie: "admin_session=valid" } },
			);
			expect(somRes.status).toBe(200);
			expect(somRes.headers.get("x-device-som")).toBe("1");
			expect(observeCount).toBe(2);

			// 3. device_observe tool annotates with SoM [0..1000] grid and scopes conversationId metadata
			const obsTool = await harness.context.tools.invoke(
				DEVICE_OBSERVE_TOOL,
				{ somGrid: true, targetId },
				{ chatKind: "webui", conversationId: "conv-vision-1", isAdmin: true },
			);
			expect(obsTool.ok).toBe(true);
			if (obsTool.ok) {
				expect(obsTool.result.content[0]?.text).toContain("SoM [0..1000] grid");
				expect(obsTool.result.images).toHaveLength(1);
			}
			expect(harness.mediaRecords[0]?.metadata).toEqual(
				expect.objectContaining({
					conversationId: "conv-vision-1",
					somAnnotated: true,
					targetId,
				}),
			);

			// 4. Connect interactive WebSocket console, receive binary frame, click + type, and verify agent yield!
			const wsUrl = `${harness.baseUrl.replace(/^http:/u, "ws:")}/ws/plugins/device-control/console?test_admin=1`;
			const ws = new WebSocket(wsUrl);
			ws.binaryType = "arraybuffer";

			const binaryFrames: ReturnType<typeof decodeDeviceConsoleBinaryFrame>[] = [];
			const jsonMessages: DeviceConsoleServerMessage[] = [];

			await new Promise<void>((resolve, reject) => {
				ws.addEventListener("open", () => resolve(), { once: true });
				ws.addEventListener("error", () => reject(new Error("ws_open_failed")), { once: true });
			});
			ws.addEventListener("message", (event) => {
				if (typeof event.data === "string") {
					jsonMessages.push(JSON.parse(event.data) as DeviceConsoleServerMessage);
				} else if (event.data instanceof ArrayBuffer) {
					binaryFrames.push(decodeDeviceConsoleBinaryFrame(event.data));
				}
			});

			ws.send(
				JSON.stringify({
					fps: 1,
					maxWidth: 640,
					som: true,
					targetId,
					type: "console.subscribe",
				}),
			);

			const deadline = Date.now() + 3_000;
			while (binaryFrames.length === 0 && Date.now() < deadline) {
				await Bun.sleep(15);
			}
			expect(binaryFrames.length).toBeGreaterThanOrEqual(1);
			expect(binaryFrames[0]?.meta.targetId).toBe(targetId);
			expect(binaryFrames[0]?.meta.somAnnotated).toBe(true);
			expect(binaryFrames[0]?.imageBytes.byteLength).toBeGreaterThan(32);

			// Dispatch interactive click + Unicode text from WebUI takeover console
			ws.send(
				JSON.stringify({
					requestId: "req-click-1",
					settleMs: 10,
					steps: [
						{ action: "tap", kind: "touch", x: 500, y: 500 },
						{ action: "type_text", kind: "keyboard", text: "罗德岛" },
					],
					type: "console.act",
				}),
			);

			while (
				!jsonMessages.some((m) => m.type === "console.ack" && m.requestId === "req-click-1") &&
				Date.now() < deadline
			) {
				await Bun.sleep(15);
			}
			const ack = jsonMessages.find(
				(m): m is Extract<DeviceConsoleServerMessage, { type: "console.ack" }> =>
					m.type === "console.ack" && m.requestId === "req-click-1",
			);
			expect(ack?.ok).toBe(true);
			expect(ack?.completedSteps).toBe(2);
			expect(ack?.humanOverrideUntilMs).toBeGreaterThan(Date.now());
			expect(baseDriver.executedSteps).toHaveLength(2);

			// While human takeover lease is active, AI agent device_act MUST yield immediately!
			const agentAttempt = await harness.context.tools.invoke(
				DEVICE_ACT_TOOL,
				{
					steps: [{ action: "tap", kind: "touch", x: 100, y: 100 }],
					targetId,
				},
				{ chatKind: "webui", isAdmin: true },
			);
			expect(agentAttempt.ok).toBe(true);
			if (agentAttempt.ok) {
				expect(JSON.parse(agentAttempt.result.content[0]?.text ?? "{}")).toEqual(
					expect.objectContaining({ error: "human_input_yield_active" }),
				);
			}

			// Releasing takeover lease allows AI agent device_act to resume immediately
			ws.close();
			await Bun.sleep(30);

			const resumedAttempt = await harness.context.tools.invoke(
				DEVICE_ACT_TOOL,
				{
					settleMs: 0,
					steps: [{ action: "tap", kind: "touch", x: 250, y: 250 }],
					targetId,
				},
				{ chatKind: "webui", isAdmin: true },
			);
			expect(resumedAttempt.ok).toBe(true);
			if (resumedAttempt.ok) {
				expect(JSON.parse(resumedAttempt.result.content[0]?.text ?? "{}")).toEqual(
					expect.objectContaining({ completedSteps: 1, ok: true }),
				);
			}
		} finally {
			await client.close();
			await harness.cleanup();
		}
	});

	test("converges gateway onStateChange across lease renewals & identical local mounts, and serializes console target-switch WS commands", async () => {
		// 1. Direct DeviceGatewayService state-change convergence
		let stateChanges = 0;
		const noopLogger = {
			child() {
				return noopLogger;
			},
			debug() {},
			error() {},
			info() {},
			trace() {},
			warn() {},
		};
		const gw = new DeviceGatewayService(noopLogger, parseDeviceControlConfig({}), undefined, () => {
			stateChanges += 1;
		});
		const targetSpec = {
			capabilities: ["frame.capture", "pointer", "system"] as const,
			captureBackend: "wayland-spectacle",
			inputBackend: "ydotool",
			label: "Workstation",
			platform: "linux" as const,
			resolution: { height: 1080, width: 1920 },
			targetId: "linux:box-a",
		};

		gw.mountLocalNode({
			handler: async () => ({}),
			hostname: "box-a.example",
			nodeId: "builtin:host-ssh:box-a",
			nodeName: "Built-in Linux SSH (box-a)",
			targets: [{ ...targetSpec, capabilities: [...targetSpec.capabilities] }],
			version: "0.53.0",
		});
		expect(stateChanges).toBe(1);

		// Re-mounting identical target descriptors must not trigger onStateChange
		gw.mountLocalNode({
			handler: async () => ({}),
			hostname: "box-a.example",
			nodeId: "builtin:host-ssh:box-a",
			nodeName: "Built-in Linux SSH (box-a)",
			targets: [{ ...targetSpec, capabilities: [...targetSpec.capabilities] }],
			version: "0.53.0",
		});
		expect(stateChanges).toBe(1);

		// Activating lease triggers 1 state change; renewing an active lease triggers 0; clearing triggers 1
		await gw.setHumanYieldLease("linux:box-a", 15_000, "takeover");
		expect(stateChanges).toBe(2);
		await gw.setHumanYieldLease("linux:box-a", 15_000, "takeover");
		await gw.setHumanYieldLease("linux:box-a", 15_000, "takeover");
		expect(stateChanges).toBe(2);
		await gw.setHumanYieldLease("linux:box-a", 0, "release");
		expect(stateChanges).toBe(3);

		// 2. Serialized console WS messages across target switches & zero per-frame status broadcasts
		const harness = await createConsoleHarness();
		const framePng = makeSolidPngBase64(160, 90, [15, 23, 42]);
		const driver = new MockDeviceDriver([
			{
				frameBase64: framePng,
				label: "Target Alpha",
				platform: "android",
				resolution: { height: 720, width: 1280 },
				targetId: "android:example:alpha",
				uiNodes: [],
			},
			{
				frameBase64: framePng,
				label: "Target Beta",
				platform: "android",
				resolution: { height: 720, width: 1280 },
				targetId: "android:example:beta",
				uiNodes: [],
			},
		]);
		const client = new DeviceNodeClient({
			authToken: "secret-edge-token",
			drivers: [driver],
			gatewayUrl: harness.nodeEndpoint,
			nodeId: "node-dual",
		});
		await client.connect();

		try {
			const wsUrl = `${harness.baseUrl.replace(/^http:/u, "ws:")}/ws/plugins/device-control/console?test_admin=1`;
			const ws = new WebSocket(wsUrl);
			ws.binaryType = "arraybuffer";
			const messages: DeviceConsoleServerMessage[] = [];
			const frames: ArrayBuffer[] = [];

			await new Promise<void>((resolve, reject) => {
				ws.addEventListener("open", () => resolve(), { once: true });
				ws.addEventListener("error", () => reject(new Error("ws_open_failed")), { once: true });
			});
			ws.addEventListener("message", (ev) => {
				if (typeof ev.data === "string") {
					messages.push(JSON.parse(ev.data) as DeviceConsoleServerMessage);
				} else if (ev.data instanceof ArrayBuffer) {
					frames.push(ev.data);
				}
			});

			// Send subscribe -> takeover -> switch subscribe -> takeover -> act back-to-back without awaiting
			ws.send(
				JSON.stringify({
					fps: 10,
					maxWidth: 640,
					som: false,
					targetId: "android:example:alpha",
					type: "console.subscribe",
				}),
			);
			ws.send(JSON.stringify({ active: true, leaseMs: 15_000, type: "console.takeover" }));
			ws.send(
				JSON.stringify({
					fps: 10,
					maxWidth: 640,
					som: false,
					targetId: "android:example:beta",
					type: "console.subscribe",
				}),
			);
			ws.send(JSON.stringify({ active: true, leaseMs: 15_000, type: "console.takeover" }));
			ws.send(
				JSON.stringify({
					requestId: "switch-act-1",
					settleMs: 0,
					steps: [{ action: "tap", kind: "touch", x: 400, y: 400 }],
					type: "console.act",
				}),
			);

			const deadline = Date.now() + 3_000;
			while (
				(!messages.some((m) => m.type === "console.ack" && m.requestId === "switch-act-1") ||
					frames.length < 3) &&
				Date.now() < deadline
			) {
				await Bun.sleep(15);
			}

			expect(messages.filter((m) => m.type === "console.error")).toEqual([]);
			const actAck = messages.find(
				(m): m is Extract<DeviceConsoleServerMessage, { type: "console.ack" }> =>
					m.type === "console.ack" && m.requestId === "switch-act-1",
			);
			expect(actAck?.ok).toBe(true);
			expect(driver.executedSteps.at(-1)?.targetId).toBe("android:example:beta");

			// Streaming additional frames under active takeover must not emit new plugin.status snapshots
			const emissionsBeforeFrames = harness.statusEmissions.length;
			const targetFrameCount = frames.length + 3;
			while (frames.length < targetFrameCount && Date.now() < deadline) {
				await Bun.sleep(20);
			}
			expect(harness.statusEmissions.length).toBe(emissionsBeforeFrames);

			ws.close();
			await Bun.sleep(30);
		} finally {
			await client.close();
			await harness.cleanup();
		}
	});
});
