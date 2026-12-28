import type { ServerWebSocket } from "bun";
import type {
	DeviceActionStep,
	DeviceObservationResult,
	DeviceTargetDescriptor,
	DeviceUiNode,
} from "@tsukaima/contracts";
import {
	createPluginContext,
	LocalIngressBridge,
	LocalRpcBridge,
	type AuditEntry,
	type PluginContext,
	type PluginDependencyBag,
	type PluginIngressPrincipal,
	type PluginIngressSocket,
	type PluginLogger,
	type PluginMediaRecord,
	type ToolInvocationContext,
} from "@tsukaima/sdk";
import { DeviceNodeClient, type DeviceDriver } from "../../../tools/device-node/src/index.ts";
import {
	createDeviceControlPlugin,
	deviceControlManifest,
	encodeRgbaToPng,
	type DeviceControlPluginOptions,
} from "./index.ts";

const enc = new TextEncoder();

interface SocketState {
	adapter?: PluginIngressSocket<unknown>;
	readonly principal: PluginIngressPrincipal;
}

export function makePngBase64(
	width: number,
	height: number,
	rgb: readonly [number, number, number],
) {
	const data = new Uint8Array(width * height * 4);
	for (let i = 0; i < data.byteLength; i += 4) {
		data[i] = rgb[0];
		data[i + 1] = rgb[1];
		data[i + 2] = rgb[2];
		data[i + 3] = 255;
	}
	return Buffer.from(encodeRgbaToPng({ data, height, width })).toString("base64");
}

export function parseFirstJsonLine(
	outcome:
		| {
				readonly ok: true;
				readonly result: { readonly content: readonly { readonly text: string }[] };
		  }
		| { readonly ok: false; readonly reason: string },
) {
	if (!outcome.ok) throw new Error(`tool_invoke_failed:${outcome.reason}`);
	const firstBlock = (outcome.result.content[0]?.text ?? "{}").split("\n\n")[0] ?? "{}";
	return JSON.parse(firstBlock) as Record<string, unknown>;
}

export const ADMIN_INVOCATION = (conversationId: string): ToolInvocationContext => ({
	conversationId,
	isAdmin: true,
	senderPlatformId: "admin-test-1",
	signal: new AbortController().signal,
});

export async function createPluginHarness(options: {
	readonly dependencies?: PluginDependencyBag;
	readonly driver: DeviceDriver;
	readonly logger?: PluginLogger;
	readonly pluginOptions?: DeviceControlPluginOptions;
	readonly shellCommands?: string[];
}) {
	const pluginId = "device-control";
	const plugin = createDeviceControlPlugin({ ...options.pluginOptions });
	const rpc = new LocalRpcBridge();
	const audits: AuditEntry[] = [];
	const mediaRecords: PluginMediaRecord[] = [];
	let baseUrl = "http://127.0.0.1:0";

	const ingress = new LocalIngressBridge({
		baseUrl: () => baseUrl,
		grantedPermissions: deviceControlManifest.permissions,
		pluginId,
	});

	const server = Bun.serve<SocketState>({
		fetch(req, srv) {
			const url = new URL(req.url);
			const prefix = `/ws/plugins/${pluginId}`;
			if (!url.pathname.startsWith(prefix)) return new Response("Not found", { status: 404 });
			const subpath = (url.pathname.slice(prefix.length) || "/") as `/${string}`;
			const route = ingress.matchWebSocket(subpath);
			if (!route) return new Response("Not found", { status: 404 });
			const principal: PluginIngressPrincipal = {
				actorId: "machine-token:mtok_cu4:test",
				kind: "machine-token",
				scopes: [`ingress:${pluginId}`],
				tokenId: "mtok_cu4",
			};
			if (srv.upgrade(req, { data: { principal } })) return undefined;
			return new Response("Upgrade required", { status: 426 });
		},
		hostname: "127.0.0.1",
		port: 0,
		websocket: {
			close(ws: ServerWebSocket<SocketState>, code: number, reason: string) {
				if (ws.data.adapter) {
					void ingress.matchWebSocket("/node")?.options.close?.(ws.data.adapter, code, reason);
				}
			},
			message(ws: ServerWebSocket<SocketState>, raw: string | Buffer) {
				if (ws.data.adapter) {
					const payload = typeof raw === "string" ? raw : new Uint8Array(raw);
					void ingress.matchWebSocket("/node")?.options.message(ws.data.adapter, payload);
				}
			},
			open(ws: ServerWebSocket<SocketState>) {
				const route = ingress.matchWebSocket("/node");
				if (!route) {
					ws.close(1008, "no_route");
					return;
				}
				const adapter: PluginIngressSocket<unknown> = {
					close: (code, reason) => ws.close(code, reason),
					id: "pws_cu4",
					principal: ws.data.principal,
					requestUrl: `${baseUrl}/ws/plugins/${pluginId}/node`,
					send: (data) => ws.send(data),
					state: route.options.createInitialState?.(ws.data.principal),
					subpath: "/node",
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
		...(options.dependencies === undefined ? {} : { dependencies: options.dependencies }),
		ingress,
		...(options.logger === undefined ? {} : { logger: options.logger }),
		manifest: deviceControlManifest,
		media: {
			async findById(id) {
				return mediaRecords.find((m) => m.id === id);
			},
			async findBySha(sha) {
				return mediaRecords.find((m) => m.sha256 === sha);
			},
			async readBytes() {
				return new Uint8Array();
			},
			async stageToTempFile() {
				throw new Error("not implemented");
			},
			async store(input) {
				const rec: PluginMediaRecord = {
					createdAt: new Date().toISOString(),
					durationMs: null,
					expiresAt: null,
					height: input.height ?? 400,
					id: `media-${mediaRecords.length + 1}`,
					kind: input.kind,
					mimeType: input.mimeType ?? "image/png",
					sha256: `sha-${mediaRecords.length + 1}`,
					sizeBytes: input.bytes.byteLength,
					source: input.source ?? "generated",
					width: input.width ?? 800,
				};
				mediaRecords.push(rec);
				return rec;
			},
		},
		pluginId,
		rpc,
		settings: {
			async get() {
				return {
					adminOnlyAct: true,
					allowRemoteShell: true,
					enabled: true,
					hostAdbEnabled: false,
					hostSshEnabled: false,
				};
			},
			onChange() {
				return () => {};
			},
		},
	});

	await plugin.setup?.(context);
	const snap = (await rpc.invoke("snapshot", {})) as { readonly listenEndpoint: string | null };
	if (!snap.listenEndpoint) throw new Error("missing listenEndpoint");
	const shellCommands = options.shellCommands ?? [];
	const client = new DeviceNodeClient({
		allowShellExec: true,
		authToken: "synthetic-token",
		drivers: [options.driver],
		gatewayUrl: snap.listenEndpoint,
		nodeId: "node-cu4-test",
		shellRunner: {
			async run(cmd) {
				shellCommands.push(cmd.join(" "));
				return { exitCode: 0, stderr: "", stdout: enc.encode("exec-ok\n") };
			},
		},
	});
	await client.connect();
	for (let i = 0; i < 40; i += 1) {
		const next = (await rpc.invoke("snapshot", {})) as { readonly nodes: readonly unknown[] };
		if (next.nodes.length > 0) break;
		await Bun.sleep(25);
	}
	return {
		audits,
		context,
		async cleanup() {
			await client.close();
			await plugin.teardown?.(context);
			server.stop(true);
		},
	};
}

export function makeFakeDriver(options: {
	readonly activeApp?: { readonly packageName: string; readonly title: string };
	readonly afterNodes?: readonly DeviceUiNode[];
	readonly beforeNodes: readonly DeviceUiNode[];
	readonly capabilities?: DeviceTargetDescriptor["capabilities"];
	readonly frameAfterBase64?: string;
	readonly frameBeforeBase64: string;
	readonly height: number;
	readonly platform?: DeviceTargetDescriptor["platform"];
	readonly targetId?: string;
	readonly width: number;
}) {
	const targetId = options.targetId ?? "desktop:test-1";
	const executedSteps: DeviceActionStep[] = [];
	let acted = false;
	const driver: DeviceDriver = {
		id: "fake-cu4",
		async executePrimitive(_targetId, step) {
			executedSteps.push(step);
			acted = true;
		},
		async listTargets() {
			return [
				{
					activeApp: options.activeApp ?? { packageName: "settings-app", title: "Settings" },
					capabilities: options.capabilities ?? [
						"frame.capture",
						"ui.tree",
						"pointer",
						"keyboard",
						"shell",
					],
					label: "Synthetic Test Target",
					platform: options.platform ?? "linux",
					resolution: { height: options.height, width: options.width },
					targetId,
				},
			];
		},
		async observe(): Promise<DeviceObservationResult> {
			const frameData =
				acted && options.frameAfterBase64 !== undefined
					? options.frameAfterBase64
					: options.frameBeforeBase64;
			const nodes =
				acted && options.afterNodes !== undefined ? options.afterNodes : options.beforeNodes;
			return {
				activeApp: options.activeApp ?? { packageName: "settings-app", title: "Settings" },
				capturedAtMs: Date.now(),
				frame: {
					base64Data: frameData,
					height: options.height,
					mimeType: "image/png",
					somAnnotated: false,
					width: options.width,
				},
				resolution: { height: options.height, width: options.width },
				targetId,
				uiNodes: [...nodes],
			};
		},
	};
	return { driver, executedSteps, targetId };
}
