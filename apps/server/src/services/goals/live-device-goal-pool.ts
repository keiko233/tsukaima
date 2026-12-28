import type { PluginLiveInteractionTool } from "@tsukaima/sdk";
import type { ResolvedModelRole } from "../model-role-routing.ts";
import {
	LiveDeviceSessionPool,
	type LiveDeviceSessionKey,
	type LiveDeviceSessionPoolOptions,
	type ManagedLiveConnection,
} from "../realtime/live-session-pool.ts";
import type { RealtimeSessionModelBroker } from "../realtime/realtime-session-core.ts";
import {
	RealtimeWsBridge,
	type RealtimeWsBridgeScheduler,
	type RealtimeWsTurnHandlers,
} from "../realtime/realtime-ws-bridge.ts";
import {
	createInteractionWithQuotaFallback,
	errorCodeOf,
	LIVE_DEVICE_GOAL_SYSTEM_INSTRUCTION,
	type DeterministicGoalLiveModelSelection,
} from "./live-device-goal-protocol.ts";

/** Keep-alive video frame interval so static screens do not starve Gemini Live video awareness. */
export const GOAL_LIVE_VIDEO_HEARTBEAT_MS = 5_000;

export interface GoalLiveBridgeOpenInput {
	readonly broker: RealtimeSessionModelBroker;
	readonly created: Awaited<ReturnType<RealtimeSessionModelBroker["createLiveInteraction"]>>;
	readonly handlers?: RealtimeWsTurnHandlers | undefined;
	readonly handshakeTimeoutMs: number;
	readonly now?: (() => number) | undefined;
	readonly scheduler: RealtimeWsBridgeScheduler;
	readonly signal?: AbortSignal | undefined;
	readonly suppressDuplicateVideoFrames?: boolean | undefined;
	readonly videoHeartbeatMs?: number | undefined;
}

export async function openGoalBridgeWithTimeout(
	input: GoalLiveBridgeOpenInput,
): Promise<RealtimeWsBridge> {
	const videoHeartbeatMs =
		input.suppressDuplicateVideoFrames === true
			? (input.videoHeartbeatMs ?? GOAL_LIVE_VIDEO_HEARTBEAT_MS)
			: undefined;
	const bridge = new RealtimeWsBridge({
		broker: input.broker,
		enableVideo: true,
		interactionId: input.created.interactionId,
		modelId: input.created.modelId,
		...(input.now === undefined ? {} : { now: input.now }),
		providerId: input.created.providerId,
		scheduler: input.scheduler,
		...(input.signal === undefined ? {} : { signal: input.signal }),
		...(input.suppressDuplicateVideoFrames === true ? { suppressDuplicateVideoFrames: true } : {}),
		...(videoHeartbeatMs === undefined ? {} : { videoHeartbeatMs }),
		...input.handlers,
	});
	let timer: unknown;
	try {
		await Promise.race([
			bridge.connect(),
			new Promise<never>((_resolve, reject) => {
				timer = input.scheduler.setTimeout(
					() =>
						reject(
							Object.assign(new Error("live_handshake_timeout"), {
								code: "live_handshake_timeout",
							}),
						),
					Math.max(1, input.handshakeTimeoutMs),
				);
			}),
		]);
		return bridge;
	} catch (error) {
		await bridge.detach().catch(() => undefined);
		await input.broker
			.cancelLiveInteraction({
				interactionId: input.created.interactionId,
				providerId: input.created.providerId,
			})
			.catch(() => undefined);
		throw error;
	} finally {
		if (timer !== undefined) input.scheduler.clearTimeout(timer);
	}
}

export class GoalLiveAcquireError extends Error {
	constructor(
		readonly stage: "create" | "handshake",
		readonly causeError: unknown,
	) {
		super(causeError instanceof Error ? causeError.message : String(causeError));
		this.name = "GoalLiveAcquireError";
	}

	get code(): string {
		return errorCodeOf(
			this.causeError,
			this.stage === "create" ? "live_create_failed" : "live_handshake_failed",
		);
	}
}

interface PooledGoalConnection extends ManagedLiveConnection {
	readonly bridge: RealtimeWsBridge;
}

interface PendingAcquireContext {
	readonly broker: RealtimeSessionModelBroker;
	readonly handlers: RealtimeWsTurnHandlers;
	readonly handshakeTimeoutMs: number;
	readonly now?: (() => number) | undefined;
	readonly prompt: string;
	readonly resolved: ResolvedModelRole;
	readonly scheduler: RealtimeWsBridgeScheduler;
	readonly selection: DeterministicGoalLiveModelSelection;
	readonly tools: readonly PluginLiveInteractionTool[];
}

export interface GoalLiveSessionAcquireInput {
	readonly broker: RealtimeSessionModelBroker;
	readonly enableVideo: boolean;
	readonly goalId: string;
	readonly handlers: RealtimeWsTurnHandlers;
	readonly handshakeTimeoutMs: number;
	readonly now?: (() => number) | undefined;
	readonly prompt: string;
	readonly resolved: ResolvedModelRole;
	readonly scheduler: RealtimeWsBridgeScheduler;
	readonly selection: DeterministicGoalLiveModelSelection;
	readonly signal: AbortSignal;
	readonly targetId: string | null;
	readonly tools: readonly PluginLiveInteractionTool[];
}

export interface GoalLiveSessionLease {
	readonly bridge: RealtimeWsBridge;
	readonly modelId: string;
	readonly providerId: string;
	readonly reused: boolean;
	markUnhealthy(reason: string): void;
	recordResumptionUpdate(handle: string, resumable: boolean): void;
	release(options?: { readonly evict?: boolean | undefined }): Promise<void>;
}

export type GoalLiveSessionPoolOptions = Omit<LiveDeviceSessionPoolOptions, "factory">;

/**
 * Wraps `LiveDeviceSessionPool` for autonomous Device Goal turns using `gemini-live-1`.
 * Keeps warm sockets alive across consecutive steps with matching preamble hashes and cleanly
 * detaches/cancels them on eviction, failure, or coordinator shutdown.
 */
export class GoalLiveSessionPool {
	readonly #keysByGoal = new Map<string, Map<string, LiveDeviceSessionKey>>();
	readonly #pending = new Map<AbortSignal, PendingAcquireContext>();
	readonly #pool: LiveDeviceSessionPool;

	constructor(options: GoalLiveSessionPoolOptions = {}) {
		this.#pool = new LiveDeviceSessionPool({
			...options,
			factory: {
				create: async (descriptor, factoryOptions) => {
					const ctx = this.#pending.get(factoryOptions.signal);
					if (ctx === undefined) throw new Error("live_pool_context_missing");
					let created: Awaited<ReturnType<RealtimeSessionModelBroker["createLiveInteraction"]>>;
					try {
						created = await createInteractionWithQuotaFallback({
							broker: ctx.broker,
							enableVideo: descriptor.enableVideo,
							omitInitialInput: true,
							prompt: ctx.prompt,
							resolved: ctx.resolved,
							selection: ctx.selection,
							signal: factoryOptions.signal,
							tools: ctx.tools,
						});
					} catch (error) {
						const code = errorCodeOf(error, "");
						if (code === "LIVE_QUOTA_EXHAUSTED") {
							this.#pool.markQuotaExhausted(ctx.selection.providerId, ctx.selection.modelId);
						}
						throw new GoalLiveAcquireError("create", error);
					}
					let bridge: RealtimeWsBridge;
					try {
						bridge = await openGoalBridgeWithTimeout({
							broker: ctx.broker,
							created,
							handlers: ctx.handlers,
							handshakeTimeoutMs: ctx.handshakeTimeoutMs,
							...(ctx.now === undefined ? {} : { now: ctx.now }),
							scheduler: ctx.scheduler,
							suppressDuplicateVideoFrames: true,
						});
					} catch (error) {
						throw new GoalLiveAcquireError("handshake", error);
					}
					const connection: PooledGoalConnection = {
						bridge,
						async close() {
							bridge.setTurnHandlers({});
							await bridge.detach().catch(() => undefined);
							await ctx.broker
								.cancelLiveInteraction({
									interactionId: created.interactionId,
									providerId: created.providerId,
								})
								.catch(() => undefined);
						},
						get connected() {
							return bridge.connected && !bridge.closed;
						},
						interactionId: created.interactionId,
						modelId: created.modelId,
						providerId: created.providerId,
					};
					return connection;
				},
			},
		});
	}

	get size(): number {
		return this.#pool.size;
	}

	async acquire(input: GoalLiveSessionAcquireInput): Promise<GoalLiveSessionLease> {
		if (input.signal.aborted) throw new Error("goal_turn_aborted");
		const key: LiveDeviceSessionKey = {
			ownerId: input.goalId,
			ownerKind: "goal",
			targetId: input.targetId,
		};
		const scoped = new AbortController();
		const onAbort = () => scoped.abort(input.signal.reason);
		input.signal.addEventListener("abort", onAbort, { once: true });
		this.#pending.set(scoped.signal, {
			broker: input.broker,
			handlers: input.handlers,
			handshakeTimeoutMs: input.handshakeTimeoutMs,
			...(input.now === undefined ? {} : { now: input.now }),
			prompt: input.prompt,
			resolved: input.resolved,
			scheduler: input.scheduler,
			selection: input.selection,
			tools: input.tools,
		});
		try {
			const lease = await this.#pool.acquire({
				descriptor: {
					actionReliabilityMode: "deterministic_agent",
					enableVideo: input.enableVideo,
					modelId: input.selection.modelId,
					providerId: input.selection.providerId,
					systemInstruction: LIVE_DEVICE_GOAL_SYSTEM_INSTRUCTION,
					tools: input.tools,
				},
				key,
				signal: scoped.signal,
			});
			let targetKeys = this.#keysByGoal.get(input.goalId);
			if (targetKeys === undefined) {
				targetKeys = new Map();
				this.#keysByGoal.set(input.goalId, targetKeys);
			}
			targetKeys.set(input.targetId ?? "none", key);
			const connection = lease.connection as PooledGoalConnection;
			if (lease.reused) connection.bridge.setTurnHandlers(input.handlers);
			return {
				bridge: connection.bridge,
				modelId: connection.modelId,
				providerId: connection.providerId,
				reused: lease.reused,
				markUnhealthy: (reason) => lease.markUnhealthy(reason),
				recordResumptionUpdate: (handle, resumable) =>
					lease.recordResumptionUpdate(handle, resumable),
				release: (options) => lease.release(options),
			};
		} finally {
			this.#pending.delete(scoped.signal);
			input.signal.removeEventListener("abort", onAbort);
		}
	}

	async evictGoal(goalId: string, reason: string): Promise<void> {
		const targetKeys = this.#keysByGoal.get(goalId);
		if (targetKeys === undefined) return;
		this.#keysByGoal.delete(goalId);
		await Promise.allSettled([...targetKeys.values()].map((key) => this.#pool.evict(key, reason)));
	}

	async shutdown(): Promise<void> {
		this.#keysByGoal.clear();
		await this.#pool.shutdown();
	}
}

export interface AcquiredGoalLiveSession {
	readonly bridge: RealtimeWsBridge;
	readonly createdUnpooled?:
		| Awaited<ReturnType<RealtimeSessionModelBroker["createLiveInteraction"]>>
		| undefined;
	readonly lease?: GoalLiveSessionLease | undefined;
	readonly modelId: string;
	readonly providerId: string;
}

export async function acquireGoalLiveSession(input: {
	readonly broker: RealtimeSessionModelBroker;
	readonly enableVideo: boolean;
	readonly goalId: string;
	readonly handlers: RealtimeWsTurnHandlers;
	readonly handshakeTimeoutMs: number;
	readonly now?: (() => number) | undefined;
	readonly prompt: string;
	readonly resolved: ResolvedModelRole;
	readonly scheduler: RealtimeWsBridgeScheduler;
	readonly selection: DeterministicGoalLiveModelSelection | undefined;
	readonly sessionPool: GoalLiveSessionPool | undefined;
	readonly signal: AbortSignal;
	readonly targetId: string | null;
	readonly tools: readonly PluginLiveInteractionTool[];
	readonly usePool: boolean;
}): Promise<AcquiredGoalLiveSession> {
	if (input.usePool && input.sessionPool !== undefined && input.selection !== undefined) {
		const lease = await input.sessionPool.acquire({
			broker: input.broker,
			enableVideo: input.enableVideo,
			goalId: input.goalId,
			handlers: input.handlers,
			handshakeTimeoutMs: input.handshakeTimeoutMs,
			...(input.now === undefined ? {} : { now: input.now }),
			prompt: input.prompt,
			resolved: input.resolved,
			scheduler: input.scheduler,
			selection: input.selection,
			signal: input.signal,
			targetId: input.targetId,
			tools: input.tools,
		});
		return {
			bridge: lease.bridge,
			lease,
			modelId: lease.modelId,
			providerId: lease.providerId,
		};
	}
	let created: Awaited<ReturnType<RealtimeSessionModelBroker["createLiveInteraction"]>>;
	try {
		created = await createInteractionWithQuotaFallback({
			broker: input.broker,
			enableVideo: input.enableVideo,
			prompt: input.prompt,
			resolved: input.resolved,
			selection: input.selection,
			signal: input.signal,
			tools: input.tools,
		});
	} catch (error) {
		throw new GoalLiveAcquireError("create", error);
	}
	try {
		const bridge = await openGoalBridgeWithTimeout({
			broker: input.broker,
			created,
			handlers: input.handlers,
			handshakeTimeoutMs: input.handshakeTimeoutMs,
			...(input.now === undefined ? {} : { now: input.now }),
			scheduler: input.scheduler,
			signal: input.signal,
			suppressDuplicateVideoFrames: true,
		});
		return {
			bridge,
			createdUnpooled: created,
			modelId: created.modelId,
			providerId: created.providerId,
		};
	} catch (error) {
		throw new GoalLiveAcquireError("handshake", error);
	}
}

export async function finalizeGoalLiveSession(input: {
	readonly aborted: boolean;
	readonly broker: RealtimeSessionModelBroker;
	readonly completedNormally: boolean;
	readonly fallbackReason: string | undefined;
	readonly session: AcquiredGoalLiveSession;
}): Promise<void> {
	const { bridge, createdUnpooled, lease } = input.session;
	if (lease !== undefined) {
		bridge.setTurnHandlers({});
		const keepWarm =
			!input.aborted && input.completedNormally && bridge.connected && !bridge.closed;
		if (!keepWarm) {
			lease.markUnhealthy(
				input.aborted ? "turn_aborted" : (input.fallbackReason ?? "turn_incomplete"),
			);
		}
		await lease.release(keepWarm ? undefined : { evict: true }).catch(() => undefined);
		return;
	}
	if (createdUnpooled === undefined) return;
	if (input.aborted || !input.completedNormally) {
		await bridge.detach().catch(() => undefined);
		await input.broker
			.cancelLiveInteraction({
				interactionId: createdUnpooled.interactionId,
				providerId: createdUnpooled.providerId,
			})
			.catch(() => undefined);
		return;
	}
	const completeRes = await bridge.complete().catch(() => ({ cancelled: false, completed: false }));
	if (!completeRes.completed && !completeRes.cancelled) {
		await input.broker
			.cancelLiveInteraction({
				interactionId: createdUnpooled.interactionId,
				providerId: createdUnpooled.providerId,
			})
			.catch(() => undefined);
	}
}
