import {
	deviceConsoleClientMessageSchema,
	devicePreviewActRequestSchema,
	encodeDeviceConsoleBinaryFrame,
	isTskbFrame,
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
import {
	fetchStreamTreeMessage,
	selectStreamCodec,
	type DeviceStreamRelayHub,
	type PreferStreamOption,
	type StreamSubscriber,
} from "./stream-relay.ts";
import type { DeviceGatewayService } from "./ws-gateway.ts";

interface ConsoleSocketState {
	bakeSom: boolean;
	closed: boolean;
	disposeHubListener?: (() => void) | undefined;
	fps: number;
	inFlightPush: boolean;
	inFlightTreePush: boolean;
	lastFastInputLeaseAtMs: number;
	lastSentSeq: number;
	maxWidth: number;
	messageQueue: Promise<void>;
	readonly principal: PluginIngressPrincipal;
	som: boolean;
	streamSubscriber?: StreamSubscriber | undefined;
	streamingTargetId?: string | undefined;
	takeoverActive: boolean;
	takeoverLeaseMs: number;
	targetId?: string | undefined;
	timer?: ReturnType<typeof setInterval> | undefined;
	treeTimer?: ReturnType<typeof setInterval> | undefined;
}

type ConsoleIngressSocket = PluginIngressSocket<ConsoleSocketState>;

const MAX_CONSOLE_WS_PAYLOAD_BYTES = 256 * 1024;
const FAST_INPUT_LEASE_REFRESH_MS = 2_000;
const STREAM_TREE_POLL_INTERVAL_MS = 1_000;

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
	return Number.isFinite(num) ? Math.min(2_560, Math.max(160, num)) : fallback;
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
	if (!gateway.config.enabled) return { error: "disabled", ok: false };
	const parsed = devicePreviewActRequestSchema.safeParse(rawInput);
	if (!parsed.success) return { error: "invalid_preview_act_request", ok: false };
	const req: DevicePreviewActRequest = parsed.data;
	let located = gateway.findTarget(req.targetId);
	if (located === null) {
		await gateway.refreshLocalProviders();
		located = gateway.findTarget(req.targetId);
	}
	if (located === null) return { error: `target_not_found:${req.targetId}`, ok: false };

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
	if (resolved.error !== undefined) return { error: resolved.error, ok: false };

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
	private readonly streamRelay: DeviceStreamRelayHub | undefined;

	public constructor(
		context: PluginContext,
		gateway: DeviceGatewayService,
		frameHub: DeviceFrameHub,
		streamRelay?: DeviceStreamRelayHub,
	) {
		this.context = context;
		this.gateway = gateway;
		this.frameHub = frameHub;
		this.streamRelay = streamRelay;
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
					inFlightTreePush: false,
					lastFastInputLeaseAtMs: 0,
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
					if (raw instanceof Uint8Array && isTskbFrame(raw)) {
						this.handleWsBinaryMessage(socket, raw);
						return;
					}
					const text = typeof raw === "string" ? raw : new TextDecoder().decode(raw);
					socket.state.messageQueue = socket.state.messageQueue
						.then(async () => {
							if (!socket.state.closed) await this.handleWsMessage(socket, text);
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

	private resetSubscription(socket: ConsoleIngressSocket): void {
		if (socket.state.timer !== undefined) clearInterval(socket.state.timer);
		if (socket.state.treeTimer !== undefined) clearInterval(socket.state.treeTimer);
		socket.state.timer = undefined;
		socket.state.treeTimer = undefined;
		socket.state.disposeHubListener?.();
		socket.state.disposeHubListener = undefined;
		const prevTargetId = socket.state.streamingTargetId;
		const prevSubscriber = socket.state.streamSubscriber;
		socket.state.streamingTargetId = undefined;
		socket.state.streamSubscriber = undefined;
		if (prevTargetId !== undefined && prevSubscriber !== undefined) {
			this.streamRelay?.unsubscribe(prevTargetId, prevSubscriber);
		}
	}

	private teardownSocket(socket: ConsoleIngressSocket): void {
		socket.state.closed = true;
		this.sockets.delete(socket);
		this.resetSubscription(socket);
		const previousTargetId = socket.state.targetId;
		const wasTakeoverActive = socket.state.takeoverActive;
		socket.state.targetId = undefined;
		socket.state.takeoverActive = false;
		socket.state.inFlightPush = false;
		socket.state.inFlightTreePush = false;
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
					{ headers: { "Cache-Control": "no-store, max-age=0" }, status: 409 },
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
			return Response.json(
				{ error: msg, ok: false },
				{
					headers: { "Cache-Control": "no-store, max-age=0" },
					status: msg.startsWith("target_not_found:") ? 404 : 502,
				},
			);
		}
	}

	private sendWsJson(socket: ConsoleIngressSocket, payload: DeviceConsoleServerMessage): void {
		try {
			socket.send(JSON.stringify(payload));
		} catch {}
	}

	private sendWsError(socket: ConsoleIngressSocket, code: string, message: string): void {
		this.sendWsJson(socket, { code, message, type: "console.error" });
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

	private async pushTreeToSocket(socket: ConsoleIngressSocket, targetId: string): Promise<void> {
		if (socket.state.closed || socket.state.targetId !== targetId || socket.state.inFlightTreePush)
			return;
		socket.state.inFlightTreePush = true;
		try {
			const msg = await fetchStreamTreeMessage(this.gateway, targetId);
			if (msg !== null && !socket.state.closed && socket.state.targetId === targetId) {
				this.sendWsJson(socket, msg);
			}
		} finally {
			socket.state.inFlightTreePush = false;
		}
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
			if (!socket.state.closed) {
				this.sendWsError(
					socket,
					"capture_failed",
					error instanceof Error ? error.message : String(error),
				);
			}
		} finally {
			socket.state.inFlightPush = false;
		}
	}

	private async attachSubscription(
		socket: ConsoleIngressSocket,
		targetId: string,
		fps: number,
		maxWidth: number,
		som: boolean,
		bakeSom: boolean,
		preferStream: PreferStreamOption,
	): Promise<void> {
		this.resetSubscription(socket);

		socket.state.targetId = targetId;
		socket.state.fps = fps;
		socket.state.maxWidth = maxWidth;
		socket.state.som = som;
		socket.state.bakeSom = bakeSom;

		if (this.streamRelay !== undefined && preferStream !== "polling") {
			const caps = this.gateway.getNodeCapabilities(targetId);
			const codec =
				caps !== null && caps.binaryFrames && caps.supportsVideoStream
					? selectStreamCodec(preferStream, caps.videoCodecs)
					: null;
			if (codec !== null) {
				const subscriber: StreamSubscriber = {
					id: socket.id,
					sendBinary: (packet) => {
						try {
							socket.send(packet);
						} catch {}
					},
					sendJson: (message) => this.sendWsJson(socket, message),
				};
				try {
					const info = await this.streamRelay.subscribe(targetId, subscriber, {
						codec,
						fps: Math.max(1, fps),
						maxWidth,
					});
					if (socket.state.closed || socket.state.targetId !== targetId) {
						this.streamRelay.unsubscribe(targetId, subscriber);
						return;
					}
					socket.state.streamingTargetId = targetId;
					socket.state.streamSubscriber = subscriber;
					this.sendWsJson(socket, {
						active: true,
						codec: info.codec,
						fps: info.fps,
						mode: info.mode,
						streamId: info.streamId,
						streamSlot: info.streamSlot,
						targetId,
						type: "console.stream",
					});
					if (som) {
						socket.state.treeTimer = setInterval(() => {
							void this.pushTreeToSocket(socket, targetId);
						}, STREAM_TREE_POLL_INTERVAL_MS);
						void this.pushTreeToSocket(socket, targetId);
					}
					return;
				} catch {
					if (socket.state.closed || socket.state.targetId !== targetId) return;
					this.sendWsJson(socket, {
						active: false,
						mode: "polling",
						targetId,
						type: "console.stream",
					});
				}
			}
		}

		socket.state.disposeHubListener = this.frameHub.subscribeTarget(targetId, () => {
			void this.pushFrameToSocket(socket, false);
		});
		const intervalMs = Math.max(66, Math.round(1_000 / fps));
		socket.state.timer = setInterval(() => {
			void this.pushFrameToSocket(socket, true);
		}, intervalMs);
		void this.pushFrameToSocket(socket, false);
	}

	private handleWsBinaryMessage(socket: ConsoleIngressSocket, raw: Uint8Array): void {
		const targetId = socket.state.targetId;
		if (targetId === undefined || this.streamRelay === undefined) return;
		if (!socket.state.takeoverActive) {
			this.sendWsError(
				socket,
				"takeover_required",
				"Enable takeover before sending binary fast input",
			);
			return;
		}
		const now = Date.now();
		if (now - socket.state.lastFastInputLeaseAtMs >= FAST_INPUT_LEASE_REFRESH_MS) {
			socket.state.lastFastInputLeaseAtMs = now;
			void this.frameHub
				.setTakeoverLease({
					active: true,
					leaseMs: socket.state.takeoverLeaseMs,
					reason: "webui_fast_input_takeover",
					targetId,
				})
				.catch(() => undefined);
		}
		this.streamRelay.forwardFastInput(targetId, raw, {
			requireTakeover: true,
			takeoverActive: socket.state.takeoverActive,
		});
	}

	private async handleWsMessage(socket: ConsoleIngressSocket, raw: string): Promise<void> {
		let parsedJson: unknown;
		try {
			parsedJson = JSON.parse(raw);
		} catch {
			this.sendWsError(socket, "invalid_json", "Malformed JSON message");
			return;
		}
		const checked = deviceConsoleClientMessageSchema.safeParse(parsedJson);
		if (!checked.success) {
			this.sendWsError(
				socket,
				"invalid_message",
				checked.error.issues[0]?.message ?? "Invalid console command",
			);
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
					await this.frameHub.setTakeoverLease({ active: false, targetId: socket.state.targetId });
				}
				await this.attachSubscription(
					socket,
					msg.targetId,
					msg.fps,
					msg.maxWidth,
					msg.som,
					msg.bakeSom ?? msg.som,
					msg.preferStream,
				);
				break;
			}
			case "console.refresh": {
				if (msg.som !== undefined) socket.state.som = msg.som;
				if (msg.bakeSom !== undefined) socket.state.bakeSom = msg.bakeSom;
				if (socket.state.streamingTargetId !== undefined) {
					if (socket.state.som) await this.pushTreeToSocket(socket, socket.state.streamingTargetId);
					await this.streamRelay?.requestKeyframe(socket.state.streamingTargetId);
				} else {
					await this.pushFrameToSocket(socket, msg.fresh, msg.includeUiTree === true);
				}
				break;
			}
			case "console.request_keyframe": {
				const targetId = socket.state.streamingTargetId ?? socket.state.targetId;
				if (targetId !== undefined && this.streamRelay !== undefined) {
					await this.streamRelay.requestKeyframe(targetId);
				}
				break;
			}
			case "console.takeover": {
				const targetId = socket.state.targetId;
				if (targetId === undefined) {
					this.sendWsError(
						socket,
						"not_subscribed",
						"Subscribe to a targetId before toggling takeover",
					);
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
				if (activeChanged && socket.state.streamingTargetId === undefined) {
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
						refreshAfter: socket.state.streamingTargetId === undefined,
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
