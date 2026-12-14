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
} from "@tsukaima/sdk";
import { DeviceNodeClient, MockDeviceDriver } from "../../../tools/device-node/src/index.ts";
import {
	DEVICE_A11Y_TOOL,
	deviceControlManifest,
	deviceControlPlugin,
	encodeRgbaToPng,
} from "./index.ts";

interface TestWsData {
	adapter?: PluginIngressSocket<unknown>;
	readonly principal: PluginIngressPrincipal;
	readonly subpath: `/${string}`;
}

function makeSolidPngB64(w: number, h: number, rgb: readonly [number, number, number]): string {
	const data = new Uint8Array(w * h * 4);
	for (let i = 0; i < data.byteLength; i += 4) {
		data[i] = rgb[0];
		data[i + 1] = rgb[1];
		data[i + 2] = rgb[2];
		data[i + 3] = 255;
	}
	return Buffer.from(encodeRgbaToPng({ data, height: h, width: w })).toString("base64");
}

async function createA11yTestHarness() {
	const pluginId = "device-control";
	const rpc = new LocalRpcBridge();
	const audits: AuditEntry[] = [];
	let baseUrl = "http://127.0.0.1:0";

	const ingress = new LocalIngressBridge({
		baseUrl: () => baseUrl,
		grantedPermissions: deviceControlManifest.permissions,
		pluginId,
	});

	const server = Bun.serve<TestWsData>({
		fetch(request, srv) {
			const url = new URL(request.url);
			const wsPrefix = `/ws/plugins/${pluginId}`;
			if (url.pathname.startsWith(wsPrefix)) {
				const subpath = (url.pathname.slice(wsPrefix.length) || "/") as `/${string}`;
				const route = ingress.matchWebSocket(subpath);
				if (route === undefined) return new Response("Not found", { status: 404 });
				if (route.options.auth.mode === "admin") {
					if (url.searchParams.get("test_admin") !== "1") {
						return new Response("Unauthorized", { status: 401 });
					}
					const principal: PluginIngressPrincipal = {
						actorId: "user:keiko",
						kind: "admin-session",
						scopes: ["*"],
						userId: "u_keiko",
						username: "keiko",
					};
					if (srv.upgrade(request, { data: { principal, subpath } })) return undefined;
					return new Response("Upgrade required", { status: 426 });
				}
				const principal: PluginIngressPrincipal = {
					actorId: "machine-token:mtok_a11y",
					kind: "machine-token",
					scopes: [`ingress:${pluginId}`],
					tokenId: "mtok_a11y",
				};
				if (srv.upgrade(request, { data: { principal, subpath } })) return undefined;
			}
			return new Response("Not found", { status: 404 });
		},
		hostname: "127.0.0.1",
		port: 0,
		websocket: {
			close(ws: ServerWebSocket<TestWsData>, code: number, reason: string) {
				const route = ingress.matchWebSocket(ws.data.subpath);
				if (ws.data.adapter !== undefined)
					void route?.options.close?.(ws.data.adapter, code, reason);
			},
			message(ws: ServerWebSocket<TestWsData>, raw: string | Buffer) {
				const route = ingress.matchWebSocket(ws.data.subpath);
				if (ws.data.adapter !== undefined) {
					const payload = typeof raw === "string" ? raw : new Uint8Array(raw);
					void route?.options.message(ws.data.adapter, payload);
				}
			},
			open(ws: ServerWebSocket<TestWsData>) {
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
					send: (data) => ws.send(data),
					state: route.options.createInitialState?.(ws.data.principal),
					subpath: ws.data.subpath,
				};
				ws.data.adapter = adapter;
				void route.options.open?.(adapter, ws.data.principal);
			},
		},
	});
	baseUrl = `http://127.0.0.1:${server.port}`;

	const context: PluginContext = createPluginContext({
		audit: {
			async record(entry) {
				audits.push(entry);
			},
		},
		ingress,
		manifest: deviceControlManifest,
		pluginId,
		rpc,
		settings: {
			async get() {
				return {
					blockedAppPatterns: "1password,alipay",
					hostAdbEnabled: false,
					hostSshEnabled: false,
				};
			},
			onChange() {
				return () => {};
			},
		},
	});

	await deviceControlPlugin.setup?.(context);
	const snap = (await rpc.invoke("snapshot", {})) as { readonly listenEndpoint: string | null };
	return {
		audits,
		baseUrl,
		async cleanup() {
			await deviceControlPlugin.teardown?.(context);
			server.stop(true);
		},
		context,
		nodeEndpoint: snap.listenEndpoint!,
		rpc,
	};
}

describe("device_a11y agent tool & unbaked vector SoM high-FPS console streaming", () => {
	test("queries semantic accessibility trees without frame overhead, executes semantic a11y actions, enforces blocked-app fences, and streams unbaked vector uiNodes at high FPS", async () => {
		const harness = await createA11yTestHarness();
		const targetId = "android:pixel-a11y";
		const driver = new MockDeviceDriver([
			{
				activeApp: {
					packageName: "org.mozilla.firefox",
					title: "Firefox Settings",
				},
				frameBase64: makeSolidPngB64(160, 90, [24, 32, 48]),
				label: "Pixel 9 Accessibility Target",
				platform: "android",
				resolution: { height: 1080, width: 1920 },
				targetId,
				uiNodes: [
					{
						actions: ["click", "focus"],
						bounds: { height: 80, width: 320, x: 80, y: 180 },
						checkable: true,
						checked: true,
						depth: 1,
						enabled: true,
						interactive: true,
						label: "Enhanced Tracking Protection",
						ref: "#1",
						resourceId: "org.mozilla.firefox:id/switch_etp",
						role: "switch",
					},
					{
						actions: ["click", "focus", "set_text", "clear_text"],
						bounds: { height: 70, width: 540, x: 80, y: 60 },
						depth: 1,
						editable: true,
						enabled: true,
						focused: false,
						interactive: true,
						label: "Search settings",
						ref: "#2",
						resourceId: "org.mozilla.firefox:id/search_query",
						role: "textbox",
					},
					{
						bounds: { height: 60, width: 300, x: 80, y: 280 },
						depth: 2,
						editable: true,
						enabled: true,
						interactive: true,
						label: "Master Password",
						password: true,
						ref: "#3",
						role: "textbox",
						value: "super-secret-pin",
					},
				],
			},
		]);

		let frameCaptures = 0;
		let treeCaptures = 0;
		const origObserve = driver.observe.bind(driver);
		driver.observe = async (opts) => {
			if (opts.includeFrame) frameCaptures += 1;
			if (opts.includeUiTree) treeCaptures += 1;
			return await origObserve(opts);
		};

		const nodeClient = new DeviceNodeClient({
			authToken: "edge-tok",
			drivers: [driver],
			gatewayUrl: harness.nodeEndpoint,
			nodeId: "node-a11y",
		});
		await nodeClient.connect();

		try {
			// 1. Zero-frame semantic query masks password values and filters by role/query
			const treeRes = await harness.context.tools.invoke(
				DEVICE_A11Y_TOOL,
				{ op: "tree", targetId },
				{ chatKind: "webui", isAdmin: true },
			);
			expect(treeRes.ok).toBe(true);
			if (treeRes.ok) {
				const text = treeRes.result.content[0]?.text ?? "";
				expect(text).toContain("Enhanced Tracking Protection");
				expect(text).toContain("actions=click|focus");
				expect(text).toContain('val="***"');
				expect(text).not.toContain("super-secret-pin");
				expect(treeRes.result.images).toBeUndefined();
			}
			expect(frameCaptures).toBe(0);
			expect(treeCaptures).toBe(1);

			const queryRes = await harness.context.tools.invoke(
				DEVICE_A11Y_TOOL,
				{ op: "query", query: "Search", role: "textbox", targetId },
				{ chatKind: "webui", isAdmin: true },
			);
			expect(queryRes.ok).toBe(true);
			if (queryRes.ok) {
				expect(queryRes.result.content[0]?.text).toContain("Matched nodes: 1 / 3");
				expect(queryRes.result.content[0]?.text).toContain("#2 textbox");
			}

			// 2. Semantic a11y act (`set_text`) resolves by resourceId without coordinates or screenshots
			const actRes = await harness.context.tools.invoke(
				DEVICE_A11Y_TOOL,
				{
					action: "set_text",
					op: "act",
					resourceId: "search_query",
					settleMs: 0,
					targetId,
					text: "DNS over HTTPS",
				},
				{ chatKind: "webui", isAdmin: true },
			);
			expect(actRes.ok).toBe(true);
			if (actRes.ok) {
				expect(actRes.result.content[0]?.text).toContain('"ok":true');
				expect(actRes.result.content[0]?.text).toContain("Updated UI hierarchy:");
			}
			expect(frameCaptures).toBe(0);
			expect(driver.executedSteps).toEqual([
				expect.objectContaining({
					step: { action: "click", kind: "pointer", x: 350, y: 95 },
				}),
				expect.objectContaining({
					step: { action: "type_text", kind: "keyboard", text: "DNS over HTTPS" },
				}),
			]);

			// 3. Blocked sensitive app fence blocks device_a11y op='act'
			driver.setTargetState(targetId, {
				activeApp: { packageName: "com.agilebits.onepassword", title: "1Password Vault" },
			});
			await nodeClient.refreshTargets();
			await Bun.sleep(25);
			const deniedRes = await harness.context.tools.invoke(
				DEVICE_A11Y_TOOL,
				{ action: "click", op: "act", targetId, targetRef: "#1" },
				{ chatKind: "webui", isAdmin: true },
			);
			expect(deniedRes.ok).toBe(true);
			if (deniedRes.ok) {
				expect(JSON.parse(deniedRes.result.content[0]?.text ?? "{}")).toEqual(
					expect.objectContaining({ error: "blocked_sensitive_app" }),
				);
			}
			driver.setTargetState(targetId, {
				activeApp: { packageName: "org.mozilla.firefox", title: "Firefox Settings" },
			});
			await nodeClient.refreshTargets();
			await Bun.sleep(25);

			// 4. WebSocket console with `som: true, bakeSom: false, fps: 10` streams raw unbaked frames
			// while attaching vector `uiNodes` in binary frame metadata AND reusing cached UI tree!
			const prevTreeCaptures = treeCaptures;
			const ws = new WebSocket(
				`${harness.baseUrl.replace(/^http:/u, "ws:")}/ws/plugins/device-control/console?test_admin=1`,
			);
			ws.binaryType = "arraybuffer";
			const frames: NonNullable<ReturnType<typeof decodeDeviceConsoleBinaryFrame>>[] = [];
			const msgs: DeviceConsoleServerMessage[] = [];

			await new Promise<void>((resolve, reject) => {
				ws.addEventListener("open", () => resolve(), { once: true });
				ws.addEventListener("error", () => reject(new Error("ws_failed")), { once: true });
			});
			ws.addEventListener("message", (ev) => {
				if (ev.data instanceof ArrayBuffer) {
					const dec = decodeDeviceConsoleBinaryFrame(ev.data);
					if (dec !== null) frames.push(dec);
				} else if (typeof ev.data === "string") {
					msgs.push(JSON.parse(ev.data) as DeviceConsoleServerMessage);
				}
			});

			ws.send(
				JSON.stringify({
					bakeSom: false,
					fps: 10,
					maxWidth: 640,
					som: true,
					targetId,
					type: "console.subscribe",
				}),
			);

			const deadline = Date.now() + 2_500;
			while (frames.length < 3 && Date.now() < deadline) {
				await Bun.sleep(25);
			}
			ws.close();

			expect(frames.length).toBeGreaterThanOrEqual(3);
			expect(frames[0]?.meta.somAnnotated).toBe(false);
			expect(frames[0]?.meta.uiNodes).toHaveLength(3);
			expect(frames[0]?.meta.uiNodes?.[0]?.ref).toBe("#1");
			// Multiple 10 FPS frames streamed while performing at most 1 UI tree dump (2.5s TTL)!
			expect(treeCaptures - prevTreeCaptures).toBeLessThanOrEqual(1);
			expect(msgs.filter((m) => m.type === "console.error")).toHaveLength(0);
		} finally {
			await nodeClient.close();
			await harness.cleanup();
		}
	});
});
