import {
	DEVICE_FAST_PATH_OBSERVE_RPC,
	DEVICE_FENCE_STATE_RPC,
	DeviceTargetFenceStateSchema,
	type GoalStatus,
	type RealtimeApprovalResolveInput,
	type RealtimePendingApproval,
	type RealtimeSessionCreateParams,
	type RealtimeSessionSummary,
	type RealtimeSessionTicket,
	type RealtimeStopSessionOutput,
	type RealtimeTokenRefreshOutput,
	type RealtimeToolInvokeInput,
} from "@tsukaima/contracts";
import type { ModelUsageLedger } from "@tsukaima/core";
import type { TsukaimaDatabase } from "@tsukaima/db";
import type { AuditEntry } from "@tsukaima/sdk";
import type { Logger } from "../logging.ts";
import { GoalRepository } from "../services/goals/goal-repository.ts";
import { FrameFenceRing } from "../services/realtime/frame-fence-ring.ts";
import { RealtimeFramePoller } from "../services/realtime/realtime-frame-poller.ts";
import type {
	RealtimeGoalControlPort,
	RealtimeGoalControlSession,
} from "../services/realtime/realtime-goal-control.ts";
import type {
	RealtimeAdminCaller,
	RealtimeClientControlMessage,
	RealtimeControlServerEvent,
	RealtimeControlSocket,
	RealtimePortFunctionResult,
	RealtimeRuntimePort,
} from "../services/realtime/realtime-runtime-port.ts";
import {
	REALTIME_DEFAULT_MAX_CONCURRENT_SESSIONS,
	REALTIME_DEFAULT_TOKEN_MINTS_PER_MINUTE,
	RealtimeSessionError,
	type RealtimeSessionCaller,
	type RealtimeSessionHandle,
	type RealtimeSessionLeasePort,
	type RealtimeSessionModelBroker,
	type RealtimeSessionStopInfo,
} from "../services/realtime/realtime-session-core.ts";
import { RealtimeSessionManager } from "../services/realtime/realtime-session-manager.ts";
import { RealtimeToolBridge } from "../services/realtime/realtime-tool-bridge.ts";
import type { RealtimeToolFunctionResult } from "../services/realtime/realtime-tool-result.ts";
import {
	RealtimeWsBridge,
	type RealtimeWsFunctionCall,
	type RealtimeWsFunctionResult,
} from "../services/realtime/realtime-ws-bridge.ts";
import type {
	RealtimeLiveFence,
	RealtimeLiveFenceReader,
} from "../services/realtime/stale-call-gate.ts";
import { TargetExecutionLeaseManager } from "../services/realtime/target-execution-lease.ts";
import {
	DEFAULT_REALTIME_COORDINATOR_SCHEDULER,
	REALTIME_APPROVAL_NOT_FOUND,
	buildRealtimeInteractionTools,
	buildRealtimeApprovalEvent,
	buildRealtimeAudioInterruptedEvent,
	buildRealtimeAudioOutputEvent,
	buildRealtimeFrameEvent,
	buildRealtimePrivacyBlockEvent,
	buildRealtimeSessionClosedEvent,
	buildRealtimeToolResultEvent,
	messageOf,
	parseWsToolCall,
	recordOf,
	targetIdFromRpcInput,
	toLiveFence,
	toPendingApproval,
	toPortFunctionResult,
	type RealtimeCoordinatorScheduler,
} from "./realtime-tool-wire.ts";

export { createRealtimeToolRegistrations } from "./realtime-tool-wire.ts";
export type { RealtimeCoordinatorScheduler } from "./realtime-tool-wire.ts";

export interface RealtimeCoordinatorDeps {
	readonly audit?: ((entry: AuditEntry) => Promise<void> | void) | undefined;
	readonly broker: RealtimeSessionModelBroker;
	readonly domainDatabase: () => TsukaimaDatabase | undefined;
	readonly goalStatusesForTarget?: ((targetId: string) => readonly GoalStatus[]) | undefined;
	readonly goals: () => RealtimeGoalControlPort | undefined;
	readonly invokeRpc: (method: string, input: unknown) => Promise<unknown>;
	readonly leaseManager?: TargetExecutionLeaseManager | undefined;
	readonly ledger: ModelUsageLedger;
	readonly maxConcurrentSessions?: number | undefined;
	readonly maxTokenMintsPerMinute?: number | undefined;
	readonly now?: (() => number) | undefined;
	readonly randomBytes?: ((size: number) => Uint8Array) | undefined;
	readonly reaperIntervalMs?: number | undefined;
	readonly runtimeLog: Logger;
	readonly scheduler?: RealtimeCoordinatorScheduler | undefined;
	readonly zombieTimeoutMs?: number | undefined;
}

interface RealtimeSessionRuntime {
	readonly subscribers: Set<RealtimeControlSocket>;
	closing: boolean;
	poller: RealtimeFramePoller | undefined;
	toolBridge: RealtimeToolBridge | undefined;
	wsBridge: RealtimeWsBridge | undefined;
}

/**
 * Owns the realtime runtime graph: per-target leases shared with GoalRunner, liveness-managed
 * sessions, the edge-redacted 1 FPS frame pipeline, the tool/approval bridge, and the optional
 * server-owned provider WebSocket for `server_ws`.
 */
export class LifecycleRealtimeCoordinator implements RealtimeRuntimePort {
	readonly leaseManager: TargetExecutionLeaseManager;
	readonly #approvalOwners = new Map<string, string>();
	readonly #audit: RealtimeCoordinatorDeps["audit"];
	readonly #broker: RealtimeSessionModelBroker;
	readonly #deps: RealtimeCoordinatorDeps;
	readonly #fenceRefresh = new Map<string, Promise<void>>();
	readonly #fences = new Map<string, RealtimeLiveFence>();
	readonly #goalRepo: GoalRepository;
	readonly #manager: RealtimeSessionManager;
	readonly #now: () => number;
	readonly #runtimeLog: Logger;
	readonly #scheduler: RealtimeCoordinatorScheduler;
	readonly #sessions = new Map<string, RealtimeSessionRuntime>();
	readonly #speechEpochs = new Map<string, number>();
	readonly #liveFenceReader: RealtimeLiveFenceReader;
	#shutdownPromise: Promise<void> | undefined;

	constructor(deps: RealtimeCoordinatorDeps) {
		this.#deps = deps;
		this.#audit = deps.audit;
		this.#broker = deps.broker;
		this.#now = deps.now ?? Date.now;
		this.#runtimeLog = deps.runtimeLog.child("tsukaima::server::realtime");
		this.#scheduler = deps.scheduler ?? DEFAULT_REALTIME_COORDINATOR_SCHEDULER;
		this.#goalRepo = new GoalRepository(deps.domainDatabase);
		this.leaseManager = deps.leaseManager ?? new TargetExecutionLeaseManager({ now: this.#now });
		this.#liveFenceReader = {
			observeClientSpeechEpoch: (sessionId, clientSpeechEpochNow) => {
				const next = Math.max(this.#speechEpochs.get(sessionId) ?? 0, clientSpeechEpochNow);
				this.#speechEpochs.set(sessionId, next);
				return next;
			},
			read: (targetId) => this.#fences.get(targetId),
		};
		this.#manager = new RealtimeSessionManager({
			audit: deps.audit,
			broker: deps.broker,
			leaseManager: this.leaseManager satisfies RealtimeSessionLeasePort,
			ledger: deps.ledger,
			maxConcurrentSessions: deps.maxConcurrentSessions ?? REALTIME_DEFAULT_MAX_CONCURRENT_SESSIONS,
			maxTokenMintsPerMinute:
				deps.maxTokenMintsPerMinute ?? REALTIME_DEFAULT_TOKEN_MINTS_PER_MINUTE,
			now: this.#now,
			onSessionStopped: (realtimeSessionId, info) =>
				this.#onSessionStopped(realtimeSessionId, info),
			pendingApprovalFor: (realtimeSessionId) => {
				const pending = this.#sessions.get(realtimeSessionId)?.toolBridge?.pendingApproval();
				return pending === undefined ? null : toPendingApproval(pending);
			},
			...(deps.randomBytes === undefined ? {} : { randomBytes: deps.randomBytes }),
			...(deps.reaperIntervalMs === undefined ? {} : { reaperIntervalMs: deps.reaperIntervalMs }),
			...(deps.zombieTimeoutMs === undefined ? {} : { zombieTimeoutMs: deps.zombieTimeoutMs }),
			scheduler: this.#scheduler,
			tools: buildRealtimeInteractionTools(),
		});
	}

	async refreshLiveFence(targetId: string): Promise<void> {
		const inFlight = this.#fenceRefresh.get(targetId);
		if (inFlight !== undefined) return await inFlight;
		const refresh = (async () => {
			try {
				const raw = await this.#deps.invokeRpc(DEVICE_FENCE_STATE_RPC, { targetId });
				const fence = toLiveFence(DeviceTargetFenceStateSchema.parse(raw));
				if (fence === undefined) this.#fences.delete(targetId);
				else this.#fences.set(targetId, fence);
			} catch (error) {
				this.#fences.delete(targetId);
				this.#runtimeLog.warn("realtime live fence refresh failed", {
					error: messageOf(error),
					targetId,
				});
			}
		})().finally(() => {
			this.#fenceRefresh.delete(targetId);
		});
		this.#fenceRefresh.set(targetId, refresh);
		return await refresh;
	}

	async createSession(
		input: RealtimeSessionCreateParams,
		caller: RealtimeAdminCaller,
	): Promise<RealtimeSessionTicket> {
		const sessionCaller: RealtimeSessionCaller = {
			chatKind: "webui",
			isAdmin: caller.isAdmin === true,
			operatorId: caller.operatorId,
			principalKind: "web",
		};
		const ticket = await this.#manager.createSession(input, sessionCaller);
		const handle = this.#manager.session(ticket.realtimeSessionId);
		if (handle === undefined) return ticket;
		try {
			const state = this.#buildSessionState(handle);
			this.#sessions.set(ticket.realtimeSessionId, state);
			await this.#startSessionState(state, handle, input.enableVideo === true);
		} catch (error) {
			await this.#manager.stopSession(ticket.realtimeSessionId, {
				orphaned: true,
				reason: "stop",
			});
			throw error;
		}
		return ticket;
	}

	listSessions(): readonly RealtimeSessionSummary[] {
		return this.#manager.listSessions();
	}

	status(realtimeSessionId: string): RealtimeSessionSummary | null {
		return (
			this.#manager
				.listSessions()
				.find((summary) => summary.realtimeSessionId === realtimeSessionId) ?? null
		);
	}

	async refreshToken(realtimeSessionId: string): Promise<RealtimeTokenRefreshOutput> {
		return await this.#manager.refreshToken(realtimeSessionId);
	}

	async stopSession(
		realtimeSessionId: string,
	): Promise<RealtimeStopSessionOutput & { readonly usage?: unknown }> {
		return await this.#manager.stopSession(realtimeSessionId, {
			orphaned: true,
			reason: "stop",
		});
	}

	heartbeat(realtimeSessionId: string): boolean {
		return this.#manager.heartbeat(realtimeSessionId);
	}

	async detachControlSocket(realtimeSessionId: string): Promise<void> {
		await this.#manager.detachControlSocket(realtimeSessionId);
	}

	async teardownByToken(
		realtimeSessionId: string,
		teardownToken: string,
	): Promise<RealtimeStopSessionOutput> {
		return await this.#manager.teardownByToken(realtimeSessionId, teardownToken);
	}

	subscribeControlSocket(realtimeSessionId: string, socket: RealtimeControlSocket): boolean {
		const state = this.#sessions.get(realtimeSessionId);
		if (state === undefined || !this.#manager.attachControlSocket(realtimeSessionId)) {
			return false;
		}
		state.subscribers.add(socket);
		const pending = state.toolBridge?.pendingApproval();
		if (pending !== undefined) {
			try {
				socket.send({
					pendingApproval: toPendingApproval(pending),
					realtimeSessionId,
					type: "realtime.approval",
				});
			} catch {
				// A dead control socket is detached by the route close handler.
			}
		}
		return true;
	}

	async receiveControlMessage(
		realtimeSessionId: string,
		message: RealtimeClientControlMessage,
	): Promise<void> {
		if (message.type === "ping" || message.type === "pong") return;
		const bridge = this.#sessions.get(realtimeSessionId)?.wsBridge;
		if (bridge === undefined) return;
		if (message.type === "audio") {
			bridge.pushClientAudio(message.data);
			return;
		}
		bridge.pushVideoFrame({
			data: message.data,
			...(message.mimeType === undefined ? {} : { mimeType: message.mimeType }),
		});
	}

	async invokeTool(input: RealtimeToolInvokeInput): Promise<RealtimePortFunctionResult> {
		const session = this.#requireSession(input.realtimeSessionId);
		return toPortFunctionResult(await this.#invokeSessionTool(session, input));
	}

	async resolveApproval(input: RealtimeApprovalResolveInput): Promise<RealtimePortFunctionResult> {
		const ownerId = this.#approvalOwners.get(input.approvalId);
		const state = ownerId === undefined ? undefined : this.#sessions.get(ownerId);
		const bridge = state?.toolBridge;
		if (ownerId === undefined || bridge === undefined) {
			await this.#safeAudit({
				action: "realtime.approval.resolve",
				actorKind: "user",
				payload: {
					approvalId: input.approvalId,
					code: "APPROVAL_NOT_FOUND",
					decision: input.decision,
					outcome: "not_found",
				},
				reason: "approval_not_found",
				result: "denied",
				targetId: input.approvalId,
				targetKind: "realtime_approval",
			});
			return toPortFunctionResult(REALTIME_APPROVAL_NOT_FOUND);
		}
		const session = this.#manager.session(ownerId);
		if (session?.targetId != null) await this.refreshLiveFence(session.targetId);
		const result = await bridge.resolveApproval(input.approvalId, input.decision);
		this.#approvalOwners.delete(input.approvalId);
		this.#publishToolResult(ownerId, result);
		const pending = bridge.pendingApproval();
		this.#broadcastApproval(ownerId, pending === undefined ? null : toPendingApproval(pending));
		return toPortFunctionResult(result);
	}

	shutdown(): Promise<void> {
		this.#shutdownPromise ??= this.#performShutdown();
		return this.#shutdownPromise;
	}

	async #performShutdown(): Promise<void> {
		const activeCount = this.#sessions.size;
		this.#runtimeLog.info("stopping realtime coordinator", { activeCount });
		const stopped = await this.#manager.shutdown();
		for (const realtimeSessionId of Array.from(this.#sessions.keys())) {
			await this.#onSessionStopped(realtimeSessionId, {
				orphaned: true,
				reason: "shutdown",
			});
		}
		this.#fences.clear();
		this.#approvalOwners.clear();
		this.#speechEpochs.clear();
		this.#fenceRefresh.clear();
		this.#runtimeLog.info("realtime coordinator stopped", { stopped });
	}

	#buildSessionState(handle: RealtimeSessionHandle): RealtimeSessionRuntime {
		const state: RealtimeSessionRuntime = {
			closing: false,
			poller: undefined,
			subscribers: new Set(),
			toolBridge: undefined,
			wsBridge: undefined,
		};
		const realtimeSessionId = handle.realtimeSessionId;
		if (handle.targetId === null) return state;
		const targetId = handle.targetId;
		const frameRing = new FrameFenceRing({ now: this.#now });
		state.toolBridge = new RealtimeToolBridge({
			audit: this.#audit,
			frameRing,
			goalControl: this.#deps.goals(),
			goalSessionFor: (sessionId) => this.#goalSessionFor(sessionId),
			goalStatusesForTarget: (target) => this.#goalStatusesForTarget(target),
			invokeRpc: (method, input) => this.#invokeDeviceRpc(method, input),
			leaseManager: this.leaseManager,
			liveFenceReader: this.#liveFenceReader,
			now: this.#now,
			targetId,
			timer: this.#scheduler,
		});
		state.poller = new RealtimeFramePoller({
			fenceReader: { read: (target) => this.#fences.get(target) },
			frameRing,
			invokeRpc: (method, input) => this.#invokeDeviceRpc(method, input),
			now: this.#now,
			onError: (error) => {
				this.#sessions.get(realtimeSessionId)?.wsBridge?.clearVideoFrame();
				this.#runtimeLog.warn("realtime frame poll failed", {
					error: messageOf(error),
					realtimeSessionId,
					targetId,
				});
			},
			scheduler: this.#scheduler,
			sink: {
				emitPrivacyBlock: (event) => {
					this.#sessions.get(realtimeSessionId)?.wsBridge?.clearVideoFrame();
					this.#broadcast(
						realtimeSessionId,
						buildRealtimePrivacyBlockEvent(realtimeSessionId, event),
					);
				},
				pushFrame: (frame) => {
					this.#sessions
						.get(realtimeSessionId)
						?.wsBridge?.pushVideoFrame({ data: frame.imageBytes, mimeType: frame.imageMime });
					this.#broadcast(realtimeSessionId, buildRealtimeFrameEvent(realtimeSessionId, frame));
				},
			},
			targetId,
		});
		return state;
	}

	async #startSessionState(
		state: RealtimeSessionRuntime,
		handle: RealtimeSessionHandle,
		enableVideo: boolean,
	): Promise<void> {
		const realtimeSessionId = handle.realtimeSessionId;
		if (handle.targetId !== null) {
			await this.refreshLiveFence(handle.targetId);
			if (state.closing) return;
			state.poller?.start();
		}
		if (handle.transport !== "server_ws") return;
		const bridge = this.#createWsBridge(handle, realtimeSessionId, enableVideo, () => state);
		state.wsBridge = bridge;
		void bridge.connect().catch((error: unknown) => {
			if (state.closing) return;
			this.#runtimeLog.warn("realtime provider websocket connect failed", {
				error: messageOf(error),
				realtimeSessionId,
			});
			void this.#manager
				.stopSession(realtimeSessionId, { orphaned: true, reason: "ws_disconnect" })
				.catch(() => {});
		});
	}

	#createWsBridge(
		handle: RealtimeSessionHandle,
		realtimeSessionId: string,
		enableVideo: boolean,
		state: () => RealtimeSessionRuntime,
	): RealtimeWsBridge {
		return new RealtimeWsBridge({
			broker: this.#broker,
			enableVideo,
			interactionId: handle.interactionId,
			modelId: handle.modelId,
			onClose: (event) => {
				if (state().closing) return;
				this.#runtimeLog.warn("realtime provider websocket closed", {
					code: event.code,
					realtimeSessionId,
				});
				void this.#manager
					.stopSession(realtimeSessionId, { orphaned: true, reason: "ws_disconnect" })
					.catch(() => {});
			},
			onError: (error) => {
				this.#runtimeLog.warn("realtime provider websocket error", {
					error: messageOf(error),
					realtimeSessionId,
				});
			},
			onFunctionCall: (call) => this.#handleWsFunctionCall(realtimeSessionId, call),
			onOutputAudio: (chunk) => {
				if (chunk.data.length === 0) return;
				this.#broadcast(
					realtimeSessionId,
					buildRealtimeAudioOutputEvent(realtimeSessionId, chunk.data),
				);
			},
			onOutputInterrupted: (info) => {
				this.#broadcast(
					realtimeSessionId,
					buildRealtimeAudioInterruptedEvent(realtimeSessionId, info.flushedBytes),
				);
			},
			providerId: handle.providerId,
			scheduler: this.#scheduler,
			usageTracker: handle.usageTracker,
		});
	}

	#requireSession(realtimeSessionId: string): RealtimeSessionHandle {
		const session = this.#manager.session(realtimeSessionId);
		if (session === undefined) {
			throw new RealtimeSessionError("SESSION_NOT_FOUND", "Realtime session not found.");
		}
		return session;
	}

	async #invokeSessionTool(
		session: RealtimeSessionHandle,
		input: RealtimeToolInvokeInput,
	): Promise<RealtimeToolFunctionResult> {
		if (session.targetId !== null && input.call.toolName !== "realtime_device_inspect") {
			await this.refreshLiveFence(session.targetId);
		}
		const bridge = this.#sessions.get(session.realtimeSessionId)?.toolBridge;
		const result: RealtimeToolFunctionResult =
			bridge === undefined
				? {
						call_id: input.fence.callId,
						event_type: "function_result",
						is_error: true,
						name: input.call.toolName,
						result: {
							aborted: true,
							code: "TARGET_UNAVAILABLE",
							reason: "realtime_session_has_no_target",
						},
					}
				: await bridge.invokeTool(input);
		this.#publishToolResult(session.realtimeSessionId, result);
		return result;
	}

	async #handleWsFunctionCall(
		realtimeSessionId: string,
		call: RealtimeWsFunctionCall,
	): Promise<RealtimeWsFunctionResult> {
		const toolCall = parseWsToolCall(call);
		if (toolCall === undefined) {
			const result: RealtimeToolFunctionResult = {
				call_id: call.callId,
				event_type: "function_result",
				is_error: true,
				name: call.name,
				result: {
					aborted: true,
					code: "INVALID_TOOL_CALL",
					reason: "invalid_or_unknown_realtime_tool",
				},
			};
			this.#publishToolResult(realtimeSessionId, result);
			return { isError: true, result: recordOf(result.result) };
		}
		const session = this.#manager.session(realtimeSessionId);
		if (session === undefined) {
			return {
				isError: true,
				result: {
					aborted: true,
					code: "SESSION_NOT_FOUND",
					reason: "realtime_session_not_found",
				},
			};
		}
		const epoch = this.#speechEpochs.get(realtimeSessionId) ?? 0;
		const rawReference = (toolCall.arguments as { readonly referenceFrameSeq?: unknown })
			.referenceFrameSeq;
		const input: RealtimeToolInvokeInput = {
			call: toolCall,
			fence: {
				callId: call.callId,
				clientBargeInDetected: false,
				clientSpeechEpochAtCall: epoch,
				clientSpeechEpochNow: epoch,
				...(typeof rawReference === "number" ? { referenceFrameSeq: rawReference } : {}),
			},
			realtimeSessionId,
		};
		const result = await this.#invokeSessionTool(session, input);
		return { isError: result.is_error, result: recordOf(result.result) };
	}

	async #invokeDeviceRpc(method: string, input: unknown): Promise<unknown> {
		if (method === DEVICE_FAST_PATH_OBSERVE_RPC) {
			const targetId = targetIdFromRpcInput(input);
			if (targetId !== undefined) await this.refreshLiveFence(targetId);
		}
		return await this.#deps.invokeRpc(method, input);
	}

	#goalSessionFor(realtimeSessionId: string): RealtimeGoalControlSession | undefined {
		const session = this.#manager.session(realtimeSessionId);
		if (session === undefined) return undefined;
		return {
			authChain: session.authChain,
			caller: {
				chatKind: "webui",
				displayName: session.operatorId,
				isAdmin: session.authChain.principal.isAdmin === true,
				sessionId: session.conversationId,
				userId: session.operatorId,
			},
		};
	}

	#goalStatusesForTarget(targetId: string): readonly GoalStatus[] {
		if (this.#deps.goalStatusesForTarget !== undefined) {
			return this.#deps.goalStatusesForTarget(targetId);
		}
		try {
			return this.#goalRepo.listActiveForTarget(targetId).map((goal) => goal.status);
		} catch {
			return ["running"];
		}
	}

	#publishToolResult(realtimeSessionId: string, result: RealtimeToolFunctionResult): void {
		const payload = recordOf(result.result);
		this.#broadcast(realtimeSessionId, buildRealtimeToolResultEvent(realtimeSessionId, result));
		const approvalId =
			payload.pendingConfirmation === true && typeof payload.approvalId === "string"
				? payload.approvalId
				: undefined;
		if (approvalId === undefined) return;
		this.#approvalOwners.set(approvalId, realtimeSessionId);
		const pending = this.#sessions.get(realtimeSessionId)?.toolBridge?.pendingApproval();
		this.#broadcastApproval(
			realtimeSessionId,
			pending === undefined ? null : toPendingApproval(pending),
		);
	}

	#broadcastApproval(
		realtimeSessionId: string,
		pendingApproval: RealtimePendingApproval | null,
	): void {
		this.#broadcast(
			realtimeSessionId,
			buildRealtimeApprovalEvent(realtimeSessionId, pendingApproval),
		);
	}

	#broadcast(realtimeSessionId: string, event: RealtimeControlServerEvent): void {
		const state = this.#sessions.get(realtimeSessionId);
		if (state === undefined) return;
		for (const socket of state.subscribers) {
			try {
				socket.send(event);
			} catch {
				// The route close handler removes dead control sockets.
			}
		}
	}

	async #onSessionStopped(realtimeSessionId: string, info: RealtimeSessionStopInfo): Promise<void> {
		const state = this.#sessions.get(realtimeSessionId);
		if (state === undefined) return;
		state.closing = true;
		state.poller?.stop();
		state.toolBridge?.dispose();
		this.#speechEpochs.delete(realtimeSessionId);
		for (const [approvalId, ownerId] of this.#approvalOwners) {
			if (ownerId === realtimeSessionId) this.#approvalOwners.delete(approvalId);
		}
		this.#broadcast(
			realtimeSessionId,
			buildRealtimeSessionClosedEvent(realtimeSessionId, info.reason),
		);
		this.#sessions.delete(realtimeSessionId);
		for (const socket of state.subscribers) {
			try {
				socket.close(1000, "session_closed");
			} catch {}
		}
		state.subscribers.clear();
		try {
			await state.wsBridge?.detach();
		} catch {}
		this.#runtimeLog.info("realtime session stopped", {
			orphaned: info.orphaned,
			realtimeSessionId,
			reason: info.reason,
		});
	}

	async #safeAudit(entry: AuditEntry): Promise<void> {
		try {
			await this.#audit?.(entry);
		} catch {
			// Audit availability must not change privileged realtime outcomes.
		}
	}
}

export function createLifecycleRealtimeCoordinator(
	deps: RealtimeCoordinatorDeps,
): LifecycleRealtimeCoordinator {
	return new LifecycleRealtimeCoordinator(deps);
}
