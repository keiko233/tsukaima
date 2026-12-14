import {
	deviceConsoleClientMessageSchema,
	devicePreviewActRequestSchema,
	encodeDeviceConsoleBinaryFrame,
	type DeviceActResult,
	type DeviceConsoleServerMessage,
	type DevicePreviewActRequest,
	type DevicePreviewFrameMeta,
} from "@tsukaima/contracts";
import type { PluginContext, PluginIngressPrincipal, PluginIngressSocket } from "@tsukaima/sdk";
import type { DeviceFrameHub, HubCapturedFrame } from "./frame-hub.ts";
import {
	DEVICE_CONSOLE_WS_INGRESS_SUBPATH,
	DEVICE_FRAME_INGRESS_SUBPATH,
	DEVICE_PREVIEW_ACT_RPC,
} from "./manifest.ts";
import { resolveActionStepsWithSnapshot } from "./media-ingest.ts";
import { evaluateStepIntentFence, evaluateTargetAppFence } from "./policy-fence.ts";
import type { DeviceGatewayService } from "./ws-gateway.ts";

interface ConsoleSocketState {
	bakeSom: boolean;
	closed: boolean;
	disposeHubListener?: (() => void) | undefined;
	fps: number;
	inFlightPush: boolean;
	lastSentSeq: number;
	maxWidth: number;
	messageQueue: Promise<void>;
	readonly principal: PluginIngressPrincipal;
	som: boolean;
	takeoverActive: boolean;
	takeoverLeaseMs: number;
	targetId?: string | undefined;
	timer?: ReturnType<typeof setInterval> | undefined;
}

type ConsoleIngressSocket = PluginIngressSocket<ConsoleSocketState>;

const MAX_CONSOLE_WS_PAYLOAD_BYTES = 256 * 1024;

function parseBoolParam(raw: string | null, fallback = false): boolean {
	if (raw === null) return fallback;
	const lower = raw.trim().toLowerCase();
	if (lower === "1" || lower === "true" || lower === "yes") return true;
	if (lower === "0" || lower === "false" || lower === "no") return false;
	return fallback;
}

function parseMaxWidthParam(raw: string | null, fallback = 640): number {
	if (raw === null) return fallback;
	const num = Number.parseInt(raw, 10);
	if (!Number.isFinite(num)) return fallback;
	return Math.min(2_560, Math.max(160, num));
}

export async function executeAdminTakeoverAct(
	context: PluginContext,
	gateway: DeviceGatewayService,
	frameHub: DeviceFrameHub,
	rawInput: unknown,
	actorId = "webui-admin",
): Promise<{
	readonly actResult?: DeviceActResult;
	readonly error?: string;
	readonly frame?: HubCapturedFrame;
	readonly humanOverrideUntilMs?: number;
	readonly ok: boolean;
}> {
	if (!gateway.config.enabled) {
		return { error: "disabled", ok: false };
	}
	const parsed = devicePreviewActRequestSchema.safeParse(rawInput);
	if (!parsed.success) {
		return { error: "invalid_preview_act_request", ok: false };
	}
	const req: DevicePreviewActRequest = parsed.data;
	let located = gateway.findTarget(req.targetId);
	if (located === null) {
		await gateway.refreshLocalProviders();
		located = gateway.findTarget(req.targetId);
	}
	if (located === null) {
		return { error: `target_not_found:${req.targetId}`, ok: false };
	}

	for (const fence of [
		evaluateTargetAppFence(located.target.activeApp, gateway.config),
		evaluateStepIntentFence(req.steps, gateway.config),
	]) {
		if (!fence.allowed) {
			try {
				await context.audit?.record({
					action: DEVICE_PREVIEW_ACT_RPC,
					actorId,
					actorKind: "user",
					...(fence.detail === undefined ? {} : { payload: { detail: fence.detail } }),
					reason: fence.reason,
					result: "denied",
					targetId: req.targetId,
					targetKind: "device",
				});
			} catch {}
			return { error: fence.reason ?? "policy_denied", ok: false };
		}
	}

	const resolved = resolveActionStepsWithSnapshot(req.steps, gateway.cachedUiNodes(req.targetId));
	if (resolved.error !== undefined) {
		return { error: resolved.error, ok: false };
	}

	const lease = await frameHub.setTakeoverLease({
		active: true,
		leaseMs: req.takeoverLeaseMs,
		reason: "webui_interactive_takeover",
		targetId: req.targetId,
	});

	try {
		const outcome = await gateway.act({
			observeAfter: false,
			settleMs: req.settleMs,
			steps: resolved.steps,
			targetId: req.targetId,
			yieldOnHumanInput: false,
		});
		try {
			await context.audit?.record({
				action: DEVICE_PREVIEW_ACT_RPC,
				actorId,
				actorKind: "user",
				payload: {
					completedSteps: outcome.completedSteps,
					ok: outcome.ok,
					totalSteps: outcome.totalSteps,
				},
				...(outcome.abortedReason === undefined ? {} : { reason: outcome.abortedReason }),
				result: outcome.ok ? "ok" : "failed",
				targetId: req.targetId,
				targetKind: "device",
			});
		} catch {}

		const frame = req.refreshAfter
			? await frameHub
					.acquireFrame({
						...(req.bakeSom === undefined ? {} : { bakeSom: req.bakeSom }),
						fastCapture: true,
						fresh: true,
						includeUiTree: req.som,
						maxWidth: req.maxWidth,
						som: req.som,
						targetId: req.targetId,
						// Force an immediate UI tree refresh right after a user action when SoM is visible
						uiTreeMaxAgeMs: 0,
					})
					.catch(() => undefined)
			: undefined;

		return {
			actResult: outcome,
			...(outcome.ok ? {} : { error: outcome.abortedReason ?? "act_failed" }),
			...(frame === undefined ? {} : { frame }),
			...(lease.humanOverrideUntilMs === undefined
				? {}
				: { humanOverrideUntilMs: lease.humanOverrideUntilMs }),
			ok: outcome.ok,
		};
	} catch (error) {
		return {
			error: error instanceof Error ? error.message : String(error),
			...(lease.humanOverrideUntilMs === undefined
				? {}
				: { humanOverrideUntilMs: lease.humanOverrideUntilMs }),
			ok: false,
		};
	}
}

export class LiveConsoleIngressController {
	private readonly context: PluginContext;
	private disposeHttp: (() => void) | undefined;
	private disposeWs: (() => void) | undefined;
	private readonly frameHub: DeviceFrameHub;
	private readonly gateway: DeviceGatewayService;
	private readonly sockets = new Set<ConsoleIngressSocket>();

	public constructor(
		context: PluginContext,
		gateway: DeviceGatewayService,
		frameHub: DeviceFrameHub,
	) {
		this.context = context;
		this.gateway = gateway;
		this.frameHub = frameHub;
	}

	public start(): void {
		if (!this.gateway.config.enabled || this.context.ingress === undefined) {
			this.stop();
			return;
		}
		if (this.disposeHttp !== undefined) return;

		this.disposeHttp = this.context.ingress.registerHttp(DEVICE_FRAME_INGRESS_SUBPATH, {
			auth: { mode: "admin" },
			handler: async (request) => await this.handleHttpFrame(request),
			methods: ["GET"],
		});

		this.disposeWs = this.context.ingress.registerWebSocket<ConsoleSocketState>(
			DEVICE_CONSOLE_WS_INGRESS_SUBPATH,
			{
				auth: { mode: "admin" },
				close: (socket) => {
					this.teardownSocket(socket);
				},
				createInitialState: (principal) => ({
					bakeSom: false,
					closed: false,
					fps: 2,
					inFlightPush: false,
					lastSentSeq: 0,
					maxWidth: 1_280,
					messageQueue: Promise.resolve(),
					principal,
					som: false,
					takeoverActive: false,
					takeoverLeaseMs: 15_000,
				}),
				maxPayloadBytes: MAX_CONSOLE_WS_PAYLOAD_BYTES,
				message: (socket, raw) => {
					if (socket.state.closed) return;
					const text = typeof raw === "string" ? raw : new TextDecoder().decode(raw);
					socket.state.messageQueue = socket.state.messageQueue
						.then(async () => {
							if (socket.state.closed) return;
							await this.handleWsMessage(socket, text);
						})
						.catch(() => undefined);
				},
				open: (socket) => {
					this.sockets.add(socket);
				},
			},
		);
	}

	public stop(): void {
		for (const socket of Array.from(this.sockets)) {
			this.teardownSocket(socket);
			try {
				socket.close(1001, "console_stopped");
			} catch {}
		}
		this.sockets.clear();
		this.disposeWs?.();
		this.disposeWs = undefined;
		this.disposeHttp?.();
		this.disposeHttp = undefined;
	}

	private teardownSocket(socket: ConsoleIngressSocket): void {
		socket.state.closed = true;
		this.sockets.delete(socket);
		if (socket.state.timer !== undefined) {
			clearInterval(socket.state.timer);
			socket.state.timer = undefined;
		}
		socket.state.disposeHubListener?.();
		socket.state.disposeHubListener = undefined;
		const previousTargetId = socket.state.targetId;
		const wasTakeoverActive = socket.state.takeoverActive;
		socket.state.targetId = undefined;
		socket.state.takeoverActive = false;
		socket.state.inFlightPush = false;
		if (wasTakeoverActive && previousTargetId !== undefined) {
			void this.frameHub
				.setTakeoverLease({ active: false, targetId: previousTargetId })
				.catch(() => undefined);
		}
	}

	private async handleHttpFrame(request: Request): Promise<Response> {
		if (!this.gateway.config.enabled) {
			return Response.json({ error: "disabled", ok: false }, { status: 503 });
		}
		const url = new URL(request.url);
		const targetId = url.searchParams.get("targetId")?.trim() ?? "";
		if (targetId.length === 0) {
			return Response.json({ error: "target_id_required", ok: false }, { status: 400 });
		}
		const maxWidth = parseMaxWidthParam(url.searchParams.get("maxWidth"), 640);
		const som = parseBoolParam(url.searchParams.get("som"), false);
		const bakeSom = parseBoolParam(url.searchParams.get("bakeSom"), som);
		const fresh = parseBoolParam(url.searchParams.get("fresh"), false);

		try {
			const captured = await this.frameHub.acquireFrame({
				bakeSom,
				fastCapture: !bakeSom,
				fresh,
				includeUiTree: som,
				maxWidth,
				signal: request.signal,
				som,
				targetId,
			});
			if (captured.bytes === undefined) {
				return Response.json(
					{
						error: "frame_unavailable",
						meta: captured.meta,
						ok: false,
						reason: captured.meta.frameUnavailableReason,
					},
					{
						headers: { "Cache-Control": "no-store, max-age=0" },
						status: 409,
					},
				);
			}
			const bodyBytes = new Uint8Array(captured.bytes);
			return new Response(bodyBytes, {
				headers: {
					"Cache-Control": "no-store, max-age=0",
					"Content-Length": String(bodyBytes.byteLength),
					"Content-Type": captured.meta.mimeType,
					"X-Device-Captured-At": String(captured.meta.capturedAtMs),
					"X-Device-Native-Height": String(captured.meta.nativeResolution.height),
					"X-Device-Native-Width": String(captured.meta.nativeResolution.width),
					"X-Device-Som": captured.meta.somAnnotated ? "1" : "0",
					"X-Device-Target-Id": captured.meta.targetId,
				},
				status: 200,
			});
		} catch (error) {
			const msg = error instanceof Error ? error.message : String(error);
			const notFound = msg.startsWith("target_not_found:");
			return Response.json(
				{ error: msg, ok: false },
				{
					headers: { "Cache-Control": "no-store, max-age=0" },
					status: notFound ? 404 : 502,
				},
			);
		}
	}

	private sendWsJson(socket: ConsoleIngressSocket, payload: DeviceConsoleServerMessage): void {
		try {
			socket.send(JSON.stringify(payload));
		} catch {}
	}

	private sendWsFrame(
		socket: ConsoleIngressSocket,
		meta: DevicePreviewFrameMeta,
		bytes: Uint8Array | undefined,
	): void {
		socket.state.lastSentSeq = meta.seq;
		if (bytes === undefined) {
			this.sendWsJson(socket, { meta, type: "console.meta" });
			return;
		}
		try {
			socket.send(encodeDeviceConsoleBinaryFrame(meta, bytes));
		} catch {}
	}

	private async pushFrameToSocket(
		socket: ConsoleIngressSocket,
		fresh: boolean,
		forceFreshTree = false,
	): Promise<void> {
		const targetId = socket.state.targetId;
		if (socket.state.closed || targetId === undefined || socket.state.inFlightPush) return;
		socket.state.inFlightPush = true;
		try {
			const intervalMs = Math.round(1_000 / Math.max(0.25, socket.state.fps));
			const captured = await this.frameHub.acquireFrame({
				bakeSom: socket.state.bakeSom,
				fastCapture: socket.state.fps >= 4 || !socket.state.bakeSom,
				fresh,
				includeUiTree: socket.state.som,
				maxAgeMs: Math.max(50, Math.round(intervalMs * 0.85)),
				maxWidth: socket.state.maxWidth,
				som: socket.state.som,
				targetId,
				...(forceFreshTree ? { uiTreeMaxAgeMs: 0 } : {}),
			});
			if (socket.state.closed || socket.state.targetId !== targetId) return;
			this.sendWsFrame(socket, captured.meta, captured.bytes);
		} catch (error) {
			if (socket.state.closed) return;
			this.sendWsJson(socket, {
				code: "capture_failed",
				message: error instanceof Error ? error.message : String(error),
				type: "console.error",
			});
		} finally {
			socket.state.inFlightPush = false;
		}
	}

	private attachSubscription(
		socket: ConsoleIngressSocket,
		targetId: string,
		fps: number,
		maxWidth: number,
		som: boolean,
		bakeSom: boolean,
	): void {
		if (socket.state.timer !== undefined) {
			clearInterval(socket.state.timer);
			socket.state.timer = undefined;
		}
		socket.state.disposeHubListener?.();
		socket.state.disposeHubListener = undefined;

		socket.state.targetId = targetId;
		socket.state.fps = fps;
		socket.state.maxWidth = maxWidth;
		socket.state.som = som;
		socket.state.bakeSom = bakeSom;

		socket.state.disposeHubListener = this.frameHub.subscribeTarget(targetId, () => {
			void this.pushFrameToSocket(socket, false);
		});

		const intervalMs = Math.max(66, Math.round(1_000 / fps));
		socket.state.timer = setInterval(() => {
			void this.pushFrameToSocket(socket, true);
		}, intervalMs);

		void this.pushFrameToSocket(socket, false);
	}

	private async handleWsMessage(socket: ConsoleIngressSocket, raw: string): Promise<void> {
		let parsedJson: unknown;
		try {
			parsedJson = JSON.parse(raw);
		} catch {
			this.sendWsJson(socket, {
				code: "invalid_json",
				message: "Malformed JSON message",
				type: "console.error",
			});
			return;
		}
		const checked = deviceConsoleClientMessageSchema.safeParse(parsedJson);
		if (!checked.success) {
			this.sendWsJson(socket, {
				code: "invalid_message",
				message: checked.error.issues[0]?.message ?? "Invalid console command",
				type: "console.error",
			});
			return;
		}

		const msg = checked.data;
		switch (msg.type) {
			case "console.subscribe": {
				if (
					socket.state.takeoverActive &&
					socket.state.targetId !== undefined &&
					socket.state.targetId !== msg.targetId
				) {
					await this.frameHub.setTakeoverLease({
						active: false,
						targetId: socket.state.targetId,
					});
				}
				this.attachSubscription(
					socket,
					msg.targetId,
					msg.fps,
					msg.maxWidth,
					msg.som,
					msg.bakeSom ?? msg.som,
				);
				break;
			}
			case "console.refresh": {
				if (msg.som !== undefined) {
					socket.state.som = msg.som;
				}
				if (msg.bakeSom !== undefined) {
					socket.state.bakeSom = msg.bakeSom;
				}
				await this.pushFrameToSocket(socket, msg.fresh, msg.includeUiTree === true);
				break;
			}
			case "console.takeover": {
				const targetId = socket.state.targetId;
				if (targetId === undefined) {
					this.sendWsJson(socket, {
						code: "not_subscribed",
						message: "Subscribe to a targetId before toggling takeover",
						type: "console.error",
					});
					return;
				}
				const activeChanged = socket.state.takeoverActive !== msg.active;
				socket.state.takeoverActive = msg.active;
				socket.state.takeoverLeaseMs = msg.leaseMs;
				const lease = await this.frameHub.setTakeoverLease({
					active: msg.active,
					leaseMs: msg.leaseMs,
					reason: "webui_live_console",
					targetId,
				});
				this.sendWsJson(socket, {
					...(lease.humanOverrideUntilMs === undefined
						? {}
						: { humanOverrideUntilMs: lease.humanOverrideUntilMs }),
					ok: lease.ok,
					type: "console.ack",
				});
				if (activeChanged) {
					await this.pushFrameToSocket(socket, false);
				}
				break;
			}
			case "console.act": {
				const targetId = socket.state.targetId;
				if (targetId === undefined) {
					this.sendWsJson(socket, {
						error: "not_subscribed",
						ok: false,
						...(msg.requestId === undefined ? {} : { requestId: msg.requestId }),
						type: "console.ack",
					});
					return;
				}
				socket.state.takeoverActive = true;
				const outcome = await executeAdminTakeoverAct(
					this.context,
					this.gateway,
					this.frameHub,
					{
						bakeSom: socket.state.bakeSom,
						maxWidth: socket.state.maxWidth,
						refreshAfter: true,
						settleMs: msg.settleMs,
						som: socket.state.som,
						steps: msg.steps,
						takeoverLeaseMs: socket.state.takeoverLeaseMs,
						targetId,
					},
					socket.principal.actorId,
				);
				this.sendWsJson(socket, {
					...(outcome.actResult === undefined
						? {}
						: { completedSteps: outcome.actResult.completedSteps }),
					...(outcome.error === undefined ? {} : { error: outcome.error }),
					...(outcome.humanOverrideUntilMs === undefined
						? {}
						: { humanOverrideUntilMs: outcome.humanOverrideUntilMs }),
					ok: outcome.ok,
					...(msg.requestId === undefined ? {} : { requestId: msg.requestId }),
					type: "console.ack",
				});
				if (outcome.frame !== undefined) {
					this.sendWsFrame(socket, outcome.frame.meta, outcome.frame.bytes);
				}
				break;
			}
		}
	}
}
