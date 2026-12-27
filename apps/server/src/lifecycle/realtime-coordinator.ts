import {
	DEVICE_FAST_PATH_OBSERVE_RPC,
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
import type {
	RealtimeWsBridge,
	RealtimeWsFunctionCall,
	RealtimeWsFunctionResult,
} from "../services/realtime/realtime-ws-bridge.ts";
import type {
	RealtimeLiveFence,
	RealtimeLiveFenceReader,
} from "../services/realtime/stale-call-gate.ts";
import { TargetExecutionLeaseManager } from "../services/realtime/target-execution-lease.ts";
import {
	DEFAULT_REALTIME_COORDINATOR_SCHEDULER,
	REALTIME_APPROVAL_NOT_FOUND,
	buildRealtimeApprovalEvent,
	buildRealtimeFrameEvent,
	buildRealtimeInteractionTools,
	buildRealtimePrivacyBlockEvent,
	buildRealtimeSessionClosedEvent,
	buildRealtimeToolResultEvent,
	createCoordinatorWsBridge,
	messageOf,
	parseWsToolCall,
	recordOf,
	refreshTargetLiveFence,
	targetIdFromRpcInput,
	toPendingApproval,
	toPortFunctionResult,
	verifyRealtimeSessionTarget,
	type RealtimeCoordinatorScheduler,
} from "./realtime-tool-wire.ts";

export { createRealtimeToolRegistrations } from "./realtime-tool-wire.ts";
export type { RealtimeCoordinatorScheduler } from "./realtime-tool-wire.ts";
import type { MemoryService } from "../services/memory-service.ts";
import {
	archiveRealtimeTranscript,
	resolveRealtimePromptWithSnapshot,
	type RealtimeTranscriptTurn,
} from "../services/realtime/realtime-memory-snapshot.ts";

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
	readonly memory?: (() => MemoryService | undefined) | undefined;
	readonly maxTokenMintsPerMinute?: number | undefined;
	readonly now?: (() => number) | undefined;
	readonly onPendingApprovalChanged?: (() => void) | undefined;
	readonly randomBytes?: ((size: number) => Uint8Array) | undefined;
	readonly reaperIntervalMs?: number | undefined;
	readonly runtimeLog: Logger;
	readonly scheduler?: RealtimeCoordinatorScheduler | undefined;
	readonly zombieTimeoutMs?: number | undefined;
}

interface RealtimeSessionRuntime {
	readonly conversationId: string;
	readonly subscribers: Set<RealtimeControlSocket>;
	readonly transcriptTurns: RealtimeTranscriptTurn[];
	closing: boolean;
	poller: RealtimeFramePoller | undefined;
	toolBridge: RealtimeToolBridge | undefined;
	wsBridge: RealtimeWsBridge | undefined;
}

export class LifecycleRealtimeCoordinator implements RealtimeRuntimePort {
	readonly leaseManager: TargetExecutionLeaseManager;
	readonly #approvalOwners = new Map<string, string>();
	readonly #audit: RealtimeCoordinatorDeps["audit"];
	readonly #broker: RealtimeSessionModelBroker;
	readonly #deps: RealtimeCoordinatorDeps;
	readonly #fenceEpochs = new Map<string, number>();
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
			onSessionStopped: (id, info) => this.#onSessionStopped(id, info),
			pendingApprovalFor: (id) => {
				const pending = this.#sessions.get(id)?.toolBridge?.pendingApproval();
				return pending === undefined ? null : toPendingApproval(pending);
			},
			promptContext: (promptInput, authChain) =>
				resolveRealtimePromptWithSnapshot({
					authChain,
					memory: () => deps.memory?.(),
					promptInput,
				}),
			...(deps.randomBytes === undefined ? {} : { randomBytes: deps.randomBytes }),
			...(deps.reaperIntervalMs === undefined ? {} : { reaperIntervalMs: deps.reaperIntervalMs }),
			...(deps.zombieTimeoutMs === undefined ? {} : { zombieTimeoutMs: deps.zombieTimeoutMs }),
			scheduler: this.#scheduler,
			tools: buildRealtimeInteractionTools(),
			verifyTarget: (targetId) =>
				verifyRealtimeSessionTarget({
					invokeRpc: this.#deps.invokeRpc,
					scheduler: this.#scheduler,
					targetId,
				}),
		});
	}

	async refreshLiveFence(targetId: string): Promise<void> {
		await refreshTargetLiveFence(
			{
				epochs: this.#fenceEpochs,
				fences: this.#fences,
				inFlight: this.#fenceRefresh,
				invokeRpc: this.#deps.invokeRpc,
				onWarn: (error, target) =>
					this.#runtimeLog.warn("realtime live fence refresh failed", {
						error: messageOf(error),
						targetId: target,
					}),
				scheduler: this.#scheduler,
			},
			targetId,
		);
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
			if (error instanceof RealtimeSessionError && error.code === "TARGET_UNAVAILABLE") {
				await this.#safeAudit({
					action: "realtime.session.create",
					actorId: sessionCaller.operatorId,
					actorKind: "user",
					payload: {
						code: "TARGET_UNAVAILABLE",
						conversationId: handle.conversationId,
						stage: "post_handshake_fence",
						targetId: handle.targetId,
					},
					reason: "TARGET_UNAVAILABLE",
					result: "denied",
					targetId: ticket.realtimeSessionId,
					targetKind: "realtime-session",
				});
			}
			throw error;
		}
		return ticket;
	}

	listSessions(): readonly RealtimeSessionSummary[] {
		return this.#manager.listSessions();
	}
	status(realtimeSessionId: string): RealtimeSessionSummary | null {
		return (
			this.#manager.listSessions().find((s) => s.realtimeSessionId === realtimeSessionId) ?? null
		);
	}
	async refreshToken(realtimeSessionId: string): Promise<RealtimeTokenRefreshOutput> {
		return await this.#manager.refreshToken(realtimeSessionId);
	}
	async stopSession(
		realtimeSessionId: string,
	): Promise<RealtimeStopSessionOutput & { readonly usage?: unknown }> {
		return await this.#manager.stopSession(realtimeSessionId, { orphaned: true, reason: "stop" });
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
			} catch {}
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
		const bridge = ownerId === undefined ? undefined : this.#sessions.get(ownerId)?.toolBridge;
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
		this.#runtimeLog.info("stopping realtime coordinator", { activeCount: this.#sessions.size });
		const stopped = await this.#manager.shutdown();
		for (const realtimeSessionId of Array.from(this.#sessions.keys())) {
			await this.#onSessionStopped(realtimeSessionId, {
				orphaned: true,
				reason: "shutdown",
				targetId: null,
			});
		}
		this.#fences.clear();
		this.#fenceEpochs.clear();
		this.#approvalOwners.clear();
		this.#speechEpochs.clear();
		this.#fenceRefresh.clear();
		this.#runtimeLog.info("realtime coordinator stopped", { stopped });
	}

	#buildSessionState(handle: RealtimeSessionHandle): RealtimeSessionRuntime {
		const state: RealtimeSessionRuntime = {
			closing: false,
			conversationId: handle.conversationId,
			poller: undefined,
			subscribers: new Set(),
			toolBridge: undefined,
			transcriptTurns: [],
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
			onPendingApprovalChanged: this.#deps.onPendingApprovalChanged,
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
			if (!this.#fences.has(handle.targetId)) {
				throw new RealtimeSessionError(
					"TARGET_UNAVAILABLE",
					"The selected device target disconnected during session startup.",
				);
			}
			if (state.closing) return;
			state.poller?.start();
		}
		if (handle.transport !== "server_ws") return;
		const bridge = createCoordinatorWsBridge({
			broker: this.#broker,
			enableVideo,
			handle,
			isClosing: () => state.closing,
			onBroadcast: (event) => this.#broadcast(realtimeSessionId, event),
			onDisconnectStop: () => {
				void this.#manager
					.stopSession(realtimeSessionId, { orphaned: true, reason: "ws_disconnect" })
					.catch(() => {});
			},
			onFunctionCall: (call) => this.#handleWsFunctionCall(realtimeSessionId, call),
			onWarn: (msg, meta) => this.#runtimeLog.warn(msg, meta),
			scheduler: this.#scheduler,
		});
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
		const result = await this.#invokeSessionTool(session, {
			call: toolCall,
			fence: {
				callId: call.callId,
				clientBargeInDetected: false,
				clientSpeechEpochAtCall: epoch,
				clientSpeechEpochNow: epoch,
				...(typeof rawReference === "number" ? { referenceFrameSeq: rawReference } : {}),
			},
			realtimeSessionId,
		});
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
		if (event.type === "realtime.tool_result" && state.transcriptTurns.length < 200) {
			state.transcriptTurns.push({
				role: "tool",
				text: JSON.stringify(event.result.result),
				toolName: typeof event.result.name === "string" ? event.result.name : null,
			});
		}
		for (const socket of state.subscribers) {
			try {
				socket.send(event);
			} catch {}
		}
	}

	async #onSessionStopped(realtimeSessionId: string, info: RealtimeSessionStopInfo): Promise<void> {
		const state = this.#sessions.get(realtimeSessionId);
		if (state === undefined) return;
		state.closing = true;
		state.poller?.stop();
		state.toolBridge?.dispose();
		this.#speechEpochs.delete(realtimeSessionId);
		if (
			info.targetId !== null &&
			!this.#manager
				.listSessions()
				.some((s) => s.realtimeSessionId !== realtimeSessionId && s.targetId === info.targetId)
		) {
			this.#fences.delete(info.targetId);
			this.#fenceEpochs.delete(info.targetId);
		}
		for (const [approvalId, ownerId] of this.#approvalOwners) {
			if (ownerId === realtimeSessionId) this.#approvalOwners.delete(approvalId);
		}
		this.#broadcast(
			realtimeSessionId,
			buildRealtimeSessionClosedEvent(realtimeSessionId, info.reason),
		);
		this.#sessions.delete(realtimeSessionId);
		if (state.transcriptTurns.length > 0) {
			void archiveRealtimeTranscript({
				conversationId: state.conversationId,
				memory: this.#deps.memory?.(),
				realtimeSessionId,
				turns: state.transcriptTurns,
			}).catch(() => {});
		}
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
		} catch {}
	}
}

export function createLifecycleRealtimeCoordinator(
	deps: RealtimeCoordinatorDeps,
): LifecycleRealtimeCoordinator {
	return new LifecycleRealtimeCoordinator(deps);
}
