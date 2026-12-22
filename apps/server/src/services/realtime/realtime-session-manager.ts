import { randomBytes } from "node:crypto";
import {
	realtimeSessionCreateInputSchema,
	realtimeSessionTicketSchema,
	type RealtimeSessionCreateInput,
	type RealtimeSessionCreateParams,
	type RealtimeSessionSummary,
	type RealtimeSessionTicket,
	type RealtimeTokenRefreshOutput,
} from "@tsukaima/contracts";
import {
	createRootAuthChain,
	DEFAULT_REALTIME_CAPABILITIES,
	ModelUsageLedger,
} from "@tsukaima/core";
import type {
	PluginLiveCreateInteractionResult,
	PluginLiveInteractionTool,
	PluginLiveMintEphemeralTokenResult,
} from "@tsukaima/sdk";
import {
	auditRealtimeSessionEvent,
	errorCode,
	freezeAuthChain,
	isTerminalCancelError,
	normalizeCaller,
	normalizeConcurrency,
	normalizeMintLimit,
	REALTIME_CONTROL_WS_PATH,
	REALTIME_SESSION_ID_BYTES,
	REALTIME_SESSION_ID_PATTERN,
	REALTIME_TEARDOWN_TOKEN_BYTES,
	REALTIME_TOKEN_MINT_WINDOW_MS,
	RealtimeSessionError,
	RealtimeTokenMintLimiter,
	toHex,
	type InternalRealtimeSession as InternalSession,
	type RealtimeSessionCaller,
	type RealtimeSessionCallerInput,
	type RealtimeSessionHandle,
	type RealtimeSessionLeasePort,
	type RealtimeSessionManagerOptions,
	type RealtimeSessionModelBroker,
	type RealtimeSessionPromptResolver,
	type RealtimeSessionStopOptions,
	type RealtimeSessionStopResult,
	type StopTeardown,
	type TokenMintReservation,
} from "./realtime-session-core.ts";
import {
	cancelRealtimeInteraction,
	createRealtimeInteraction,
	resolveRealtimeModel,
	resolveRealtimePrompt,
} from "./realtime-session-interaction.ts";
import {
	RealtimeUsageTracker,
	type RealtimeUsageBillingMode,
	type RealtimeUsageRateTable,
} from "./realtime-usage-tracker.ts";
import {
	constantTimeTeardownTokenMatch,
	RealtimeSessionLivenessReaper,
	type RealtimeLivenessDue,
	type RealtimeSessionLiveness,
} from "./realtime-liveness.ts";

export {
	REALTIME_CONTROL_WS_PATH,
	REALTIME_DEFAULT_MAX_CONCURRENT_SESSIONS,
	REALTIME_DEFAULT_SYSTEM_INSTRUCTION,
	REALTIME_DEFAULT_TOKEN_MINTS_PER_MINUTE,
	REALTIME_VOICE_ONLY_SYSTEM_INSTRUCTION,
	REALTIME_SESSION_ID_PATTERN,
	REALTIME_TOKEN_MINT_WINDOW_MS,
	RealtimeSessionError,
	type RealtimeSessionCaller,
	type RealtimeSessionCallerInput,
	type RealtimeSessionErrorCode,
	type RealtimeSessionHandle,
	type RealtimeSessionLeasePort,
	type RealtimeSessionManagerOptions,
	type RealtimeSessionModelBroker,
	type RealtimeSessionPromptContext,
	type RealtimeSessionPromptInput,
	type RealtimeSessionPromptResolver,
	type RealtimeSessionStopOptions,
	type RealtimeSessionStopReason,
	type RealtimeSessionStopResult,
} from "./realtime-session-core.ts";
export {
	constantTimeTeardownTokenMatch,
	REALTIME_HEARTBEAT_INTERVAL_MS,
	REALTIME_REAPER_INTERVAL_MS,
	REALTIME_ZOMBIE_TIMEOUT_MS,
	type RealtimeLivenessDue,
	type RealtimeLivenessScheduler,
	type RealtimeSessionLiveness,
} from "./realtime-liveness.ts";

/**
 * Owns the realtime session lifecycle: model resolution, interaction creation, interaction-scoped
 * token minting/refresh/revocation, concurrency and token-mint rate limits, frozen realtime
 * AuthChains, lease release, audit records, and exactly-once usage finalization.
 */
export class RealtimeSessionManager {
	readonly #audit: RealtimeSessionManagerOptions["audit"];
	readonly #broker: RealtimeSessionModelBroker;
	readonly #leaseManager: RealtimeSessionLeasePort | undefined;
	readonly #ledger: ModelUsageLedger;
	readonly #liveness: RealtimeSessionLivenessReaper;
	readonly #maxConcurrentSessions: number;
	readonly #mintLimiter: RealtimeTokenMintLimiter;
	readonly #now: () => number;
	readonly #onSessionStopped: RealtimeSessionManagerOptions["onSessionStopped"];
	readonly #pendingApprovalFor: RealtimeSessionManagerOptions["pendingApprovalFor"];
	readonly #promptContext: RealtimeSessionPromptResolver | undefined;
	readonly #randomBytes: (size: number) => Uint8Array;
	readonly #rates: RealtimeUsageRateTable | undefined;
	readonly #sessions = new Map<string, InternalSession>();
	readonly #stopping = new Map<string, Promise<RealtimeSessionStopResult>>();
	readonly #tools: readonly PluginLiveInteractionTool[];
	readonly #usageBillingMode: RealtimeUsageBillingMode | undefined;
	readonly #verifyTarget: ((targetId: string) => Promise<void>) | undefined;
	#createLock: Promise<void> = Promise.resolve();

	constructor(options: RealtimeSessionManagerOptions) {
		this.#audit = options.audit;
		this.#broker = options.broker;
		this.#leaseManager = options.leaseManager;
		this.#ledger = options.ledger ?? new ModelUsageLedger();
		this.#now = options.now ?? Date.now;
		this.#liveness = new RealtimeSessionLivenessReaper({
			now: this.#now,
			port: {
				listSessionLiveness: () => this.#sessionLivenessViews(),
				releaseAllLeases: () => this.#leaseManager?.releaseAll?.() ?? 0,
				stopSession: (realtimeSessionId, stopOptions) =>
					this.stopSession(realtimeSessionId, stopOptions),
			},
			...(options.reaperIntervalMs === undefined
				? {}
				: { reaperIntervalMs: options.reaperIntervalMs }),
			...(options.scheduler === undefined ? {} : { scheduler: options.scheduler }),
			...(options.zombieTimeoutMs === undefined
				? {}
				: { zombieTimeoutMs: options.zombieTimeoutMs }),
		});
		this.#maxConcurrentSessions = normalizeConcurrency(options.maxConcurrentSessions);
		this.#mintLimiter = new RealtimeTokenMintLimiter({
			maxMints: normalizeMintLimit(options.maxTokenMintsPerMinute),
			now: this.#now,
			windowMs: Math.max(1, Math.trunc(options.tokenMintWindowMs ?? REALTIME_TOKEN_MINT_WINDOW_MS)),
		});
		this.#onSessionStopped = options.onSessionStopped;
		this.#pendingApprovalFor = options.pendingApprovalFor;
		this.#promptContext = options.promptContext;
		this.#randomBytes = options.randomBytes ?? randomBytes;
		this.#rates = options.rates;
		this.#tools = options.tools ?? [];
		this.#usageBillingMode = options.usageBillingMode;
		this.#verifyTarget = options.verifyTarget;
	}

	get activeSessionCount(): number {
		return this.#sessions.size;
	}

	get maxConcurrentSessions(): number {
		return this.#maxConcurrentSessions;
	}

	async createSession(
		params: RealtimeSessionCreateParams,
		callerInput?: RealtimeSessionCallerInput,
	): Promise<RealtimeSessionTicket> {
		const input = realtimeSessionCreateInputSchema.parse(params);
		const caller = normalizeCaller(callerInput);
		let releaseLock!: () => void;
		const previous = this.#createLock;
		this.#createLock = new Promise<void>((resolve) => {
			releaseLock = resolve;
		});
		await previous;
		let reservation: TokenMintReservation | undefined;
		let initialModelId: string | undefined;
		let supersededCount = 0;
		try {
			if (input.targetId !== undefined) {
				await this.#verifyTarget?.(input.targetId);
			}
			reservation = this.#mintLimiter.reserve(caller.operatorId);
			const resolved = await resolveRealtimeModel(this.#broker, input);
			initialModelId = resolved.modelId;
			const prePromptNowMs = this.#now();
			const prePromptAuthChain = freezeAuthChain(
				createRootAuthChain({
					expiresAtMs: prePromptNowMs + input.maxDurationSeconds * 1_000,
					nowMs: prePromptNowMs,
					principal: {
						chatKind: caller.chatKind ?? "webui",
						id: caller.operatorId,
						isAdmin: caller.isAdmin === true,
						kind: caller.principalKind ?? "web",
					},
					profileId: "realtime",
					requestedCapabilities: DEFAULT_REALTIME_CAPABILITIES,
					rootConversationId: input.conversationId,
					surface: "realtime",
				}),
			);
			const prompt = await resolveRealtimePrompt(
				this.#promptContext,
				input,
				resolved.modelId,
				resolved.providerId,
				prePromptAuthChain,
			);
			supersededCount = await this.#supersedeActiveSessions(input, caller);
			const interaction = await createRealtimeInteraction({
				broker: this.#broker,
				createInput: input,
				modelId: resolved.modelId,
				prompt,
				providerId: resolved.providerId,
				tools: input.targetId === undefined ? [] : this.#tools,
			});
			const modelId = interaction.modelId;
			const providerId = interaction.providerId;
			const minted = await this.#mintInitialToken(input, interaction);
			const nowMs = this.#now();
			const hardDeadlineAtMs = nowMs + input.maxDurationSeconds * 1_000;
			const realtimeSessionId = `rtc_${toHex(this.#randomBytes(REALTIME_SESSION_ID_BYTES))}`;
			const teardownToken = toHex(this.#randomBytes(REALTIME_TEARDOWN_TOKEN_BYTES));
			const authChain = freezeAuthChain(
				createRootAuthChain({
					nowMs,
					profileId: "realtime",
					principal: {
						chatKind: caller.chatKind ?? "webui",
						id: caller.operatorId,
						isAdmin: caller.isAdmin === true,
						kind: caller.principalKind ?? "web",
					},
					requestedCapabilities: DEFAULT_REALTIME_CAPABILITIES,
					rootConversationId: input.conversationId,
					surface: "realtime",
					expiresAtMs: hardDeadlineAtMs,
				}),
			);
			const usageTracker = new RealtimeUsageTracker({
				...(this.#usageBillingMode === undefined ? {} : { billingMode: this.#usageBillingMode }),
				ledger: this.#ledger,
				modelId,
				now: this.#now,
				providerId,
				...(this.#rates === undefined ? {} : { rates: this.#rates }),
				startedAtMs: nowMs,
				transport: input.transport,
			});
			const ticket = realtimeSessionTicketSchema.parse({
				authToken: minted.authToken,
				authTokenExpiresAt: minted.expiresAt,
				capabilities: interaction.capabilities,
				controlWsPath: REALTIME_CONTROL_WS_PATH,
				hardDeadlineAt: new Date(hardDeadlineAtMs).toISOString(),
				interactionId: interaction.interactionId,
				modelId,
				...(prompt.personaName === undefined ? {} : { personaName: prompt.personaName }),
				providerId,
				realtimeSessionId,
				targetId: input.targetId ?? null,
				teardownToken,
				transport: input.transport,
				...(interaction.webrtcEndpointUrl === undefined
					? {}
					: { webrtcEndpointUrl: interaction.webrtcEndpointUrl }),
			});
			const session: InternalSession = {
				authChain,
				authToken: minted.authToken,
				authTokenExpiresAt: minted.expiresAt,
				capabilities: interaction.capabilities,
				conversationId: input.conversationId,
				createdAtMs: nowMs,
				hardDeadlineAtMs,
				input,
				interactionId: interaction.interactionId,
				lastActivityAtMs: nowMs,
				modelId,
				operatorId: caller.operatorId,
				providerId,
				realtimeSessionId,
				targetId: input.targetId ?? null,
				teardownToken,
				tokens: [minted.authToken],
				transport: input.transport,
				usageTracker,
				webrtcEndpointUrl: interaction.webrtcEndpointUrl,
			};
			this.#sessions.set(realtimeSessionId, session);
			this.#liveness.start();
			reservation = undefined;
			await auditRealtimeSessionEvent(this.#audit, "realtime.session.create", {
				actorId: caller.operatorId,
				payload: {
					conversationId: input.conversationId,
					...(initialModelId === modelId ? {} : { fallbackFromModelId: initialModelId }),
					interactionId: interaction.interactionId,
					maxDurationSeconds: input.maxDurationSeconds,
					modelId,
					providerId,
					supersededCount,
					targetId: input.targetId ?? null,
					transport: input.transport,
				},
				result: "ok",
				targetId: realtimeSessionId,
			});
			return ticket;
		} catch (error) {
			if (reservation !== undefined) this.#mintLimiter.release(caller.operatorId, reservation);
			const code = error instanceof RealtimeSessionError ? error.code : errorCode(error);
			const denied =
				code === "TOKEN_RATE_LIMITED" ||
				code === "MAX_CONCURRENT_SESSIONS" ||
				code === "TARGET_UNAVAILABLE";
			await auditRealtimeSessionEvent(this.#audit, "realtime.session.create", {
				actorId: caller.operatorId,
				payload: {
					conversationId: input.conversationId,
					targetId: input.targetId ?? null,
					...(code === undefined ? {} : { code }),
				},
				...(code === undefined ? {} : { reason: code }),
				result: denied ? "denied" : "failed",
				targetId: input.conversationId,
			});
			if (error instanceof RealtimeSessionError) throw error;
			if (code === "LIVE_QUOTA_EXHAUSTED") throw error;
			throw new RealtimeSessionError(
				"INTERACTION_CREATE_FAILED",
				`Realtime interaction creation failed${code === undefined ? "" : ` (${code})`}`,
				{ cause: error },
			);
		} finally {
			releaseLock();
		}
	}

	async refreshToken(realtimeSessionId: string): Promise<RealtimeTokenRefreshOutput> {
		const session = this.#requireSession(realtimeSessionId);
		const operatorId = session.operatorId;
		if (this.#now() >= session.hardDeadlineAtMs) {
			await this.stopSession(realtimeSessionId, { orphaned: true, reason: "hard_deadline" });
			throw new RealtimeSessionError("SESSION_EXPIRED", "Realtime session has expired.");
		}
		const reservation = this.#mintLimiter.reserve(operatorId);
		try {
			const minted = await this.#broker.mintLiveEphemeralToken({
				interactionId: session.interactionId,
				maxDurationSeconds: session.input.maxDurationSeconds,
				providerId: session.providerId,
			});
			session.tokens.push(minted.authToken);
			session.authToken = minted.authToken;
			session.authTokenExpiresAt = minted.expiresAt;
			return {
				authToken: minted.authToken,
				authTokenExpiresAt: minted.expiresAt,
				...(session.webrtcEndpointUrl === undefined
					? {}
					: { webrtcEndpointUrl: session.webrtcEndpointUrl }),
			};
		} catch (error) {
			this.#mintLimiter.release(operatorId, reservation);
			if (error instanceof RealtimeSessionError) throw error;
			throw new RealtimeSessionError("TOKEN_MINT_FAILED", "Realtime token mint failed.", {
				cause: error,
			});
		}
	}

	async stopSession(
		realtimeSessionId: string,
		options: RealtimeSessionStopOptions = {},
	): Promise<RealtimeSessionStopResult> {
		const inFlight = this.#stopping.get(realtimeSessionId);
		if (inFlight !== undefined) {
			await inFlight;
			return { stopped: false };
		}
		const session = this.#sessions.get(realtimeSessionId);
		if (session === undefined) return { stopped: false };
		this.#sessions.delete(realtimeSessionId);
		if (this.#sessions.size === 0) this.#liveness.stop();
		session.stopPromise = this.#stopAndFinalize(session, options);
		this.#stopping.set(realtimeSessionId, session.stopPromise);
		try {
			return await session.stopPromise;
		} finally {
			this.#stopping.delete(realtimeSessionId);
		}
	}

	/** Marks the control WebSocket as attached and refreshes liveness for the session. */
	attachControlSocket(realtimeSessionId: string): boolean {
		const session = this.#sessions.get(realtimeSessionId);
		if (session === undefined) return false;
		session.controlAttached = true;
		session.lastActivityAtMs = this.#now();
		return true;
	}

	/** Records one control WebSocket heartbeat. Returns false once the session is gone. */
	heartbeat(realtimeSessionId: string): boolean {
		const session = this.#sessions.get(realtimeSessionId);
		if (session === undefined) return false;
		session.lastActivityAtMs = this.#now();
		return true;
	}

	/** Stops a session when its control WebSocket disconnects unexpectedly. */
	async detachControlSocket(realtimeSessionId: string): Promise<RealtimeSessionStopResult> {
		const session = this.#sessions.get(realtimeSessionId);
		if (session === undefined) return { stopped: false };
		session.controlAttached = false;
		return this.stopSession(realtimeSessionId, { orphaned: true, reason: "ws_disconnect" });
	}

	/**
	 * Unload-beacon teardown. The 256-bit teardown token is compared with `crypto.timingSafeEqual`
	 * and a mismatch never reveals whether the session id exists.
	 */
	async teardownByToken(
		realtimeSessionId: string,
		teardownToken: string,
	): Promise<RealtimeSessionStopResult> {
		const session = this.#sessions.get(realtimeSessionId);
		if (session === undefined) return { stopped: false };
		if (!constantTimeTeardownTokenMatch(session.teardownToken, teardownToken)) {
			return { stopped: false };
		}
		return this.stopSession(realtimeSessionId, { orphaned: true, reason: "beacon" });
	}

	/** Read-only liveness view, used by tests and diagnostics. */
	sessionLiveness(realtimeSessionId: string): RealtimeSessionLiveness | undefined {
		const session = this.#sessions.get(realtimeSessionId);
		if (session === undefined) return undefined;
		return Object.freeze({
			controlAttached: session.controlAttached === true,
			createdAtMs: session.createdAtMs,
			hardDeadlineAtMs: session.hardDeadlineAtMs,
			lastActivityAtMs: session.lastActivityAtMs,
			realtimeSessionId: session.realtimeSessionId,
		});
	}

	/** Runs one zombie / hard-deadline sweep immediately. */
	async reap(): Promise<readonly RealtimeLivenessDue[]> {
		return this.#liveness.reap();
	}

	/** Stops the reaper and tears down every active session during server shutdown. */
	async shutdown(): Promise<number> {
		return this.#liveness.shutdown();
	}

	session(realtimeSessionId: string): RealtimeSessionHandle | undefined {
		const session = this.#sessions.get(realtimeSessionId);
		if (session === undefined) return undefined;
		return Object.freeze({
			authChain: session.authChain,
			capabilities: session.capabilities,
			conversationId: session.conversationId,
			createdAtMs: session.createdAtMs,
			hardDeadlineAtMs: session.hardDeadlineAtMs,
			interactionId: session.interactionId,
			modelId: session.modelId,
			operatorId: session.operatorId,
			providerId: session.providerId,
			realtimeSessionId: session.realtimeSessionId,
			targetId: session.targetId,
			transport: session.transport,
			usageTracker: session.usageTracker,
		});
	}

	listSessions(): readonly RealtimeSessionSummary[] {
		return [...this.#sessions.values()].map((session) =>
			Object.freeze({
				hardDeadlineAt: new Date(session.hardDeadlineAtMs).toISOString(),
				interactionId: session.interactionId,
				modelId: session.modelId,
				pendingApproval: this.#pendingApprovalFor?.(session.realtimeSessionId) ?? null,
				providerId: session.providerId,
				realtimeSessionId: session.realtimeSessionId,
				targetId: session.targetId,
				transport: session.transport,
			}),
		);
	}

	usageLedger(): ModelUsageLedger {
		return this.#ledger;
	}

	#sessionLivenessViews(): readonly RealtimeSessionLiveness[] {
		return [...this.#sessions.values()].map((session) => ({
			controlAttached: session.controlAttached === true,
			createdAtMs: session.createdAtMs,
			hardDeadlineAtMs: session.hardDeadlineAtMs,
			lastActivityAtMs: session.lastActivityAtMs,
			realtimeSessionId: session.realtimeSessionId,
		}));
	}

	async #stopAndFinalize(
		session: InternalSession,
		options: RealtimeSessionStopOptions,
	): Promise<RealtimeSessionStopResult> {
		const reason = options.reason ?? "stop";
		const orphaned = options.orphaned ?? session.controlAttached !== true;
		const leaseCount = this.#leaseManager?.releaseByOwner(session.realtimeSessionId) ?? 0;
		try {
			await this.#onSessionStopped?.(session.realtimeSessionId, {
				orphaned,
				reason,
				targetId: session.targetId,
			});
		} catch {
			// Session cleanup callbacks must never prevent teardown completion.
		}
		const teardown = await this.#teardownUpstream(session, orphaned, leaseCount);
		const usage = session.usageTracker.finalize();
		await auditRealtimeSessionEvent(this.#audit, "realtime.session.stop", {
			actorId: session.operatorId,
			payload: {
				cancelAttempts: teardown.attempts,
				cancelFallbackUsed: teardown.fallbackUsed,
				cancelled: teardown.cancelled,
				conversationId: session.conversationId,
				interactionId: session.interactionId,
				leaseCount: teardown.leaseCount,
				orphaned,
				reason,
				revokedTokens: teardown.revokedTokens,
				targetId: session.targetId,
				transport: session.transport,
				usage,
			},
			...(teardown.auditErrors.length === 0 ? {} : { reason: teardown.auditErrors.join(",") }),
			result: teardown.auditErrors.length === 0 ? "ok" : "failed",
			targetId: session.realtimeSessionId,
		});
		return { stopped: true, usage };
	}

	async #teardownUpstream(
		session: InternalSession,
		orphaned: boolean,
		leaseCount: number,
	): Promise<StopTeardown> {
		const errors: string[] = [];
		const uniqueTokens = [...new Set(session.tokens)];
		let revokedTokens = 0;
		for (const token of uniqueTokens) {
			try {
				const result = await this.#broker.revokeLiveEphemeralToken({
					authToken: token,
					interactionId: session.interactionId,
					providerId: session.providerId,
				});
				if (result.revoked) revokedTokens += 1;
			} catch (error) {
				errors.push(errorCode(error) ?? "TOKEN_REVOKE_FAILED");
			}
		}
		let cancel = { attempts: 0, cancelled: false, fallbackUsed: false };
		if (orphaned) {
			cancel = await cancelRealtimeInteraction(this.#broker, session);
			if (!cancel.cancelled) errors.push("INTERACTION_CANCEL_FAILED");
		}
		return { ...cancel, auditErrors: errors, leaseCount, revokedTokens };
	}

	async #supersedeActiveSessions(
		input: RealtimeSessionCreateInput,
		caller: RealtimeSessionCaller,
	): Promise<number> {
		const overflow = this.#sessions.size - this.#maxConcurrentSessions + 1;
		if (overflow <= 0) return 0;
		if (!input.supersedeExisting) {
			throw new RealtimeSessionError(
				"MAX_CONCURRENT_SESSIONS",
				`Maximum concurrent realtime sessions (${this.#maxConcurrentSessions}) reached.`,
			);
		}
		const victims = [...this.#sessions.values()]
			.toSorted((left, right) => left.createdAtMs - right.createdAtMs)
			.slice(0, overflow);
		for (const victim of victims) {
			await this.stopSession(victim.realtimeSessionId, {
				orphaned: true,
				reason: "supersede",
			});
			await auditRealtimeSessionEvent(this.#audit, "realtime.session.supersede", {
				actorId: caller.operatorId,
				payload: {
					reason: "max_concurrent_sessions",
					replacementConversationId: input.conversationId,
					replacementOperatorId: caller.operatorId,
				},
				result: "ok",
				targetId: victim.realtimeSessionId,
			});
		}
		return victims.length;
	}

	async #mintInitialToken(
		input: RealtimeSessionCreateInput,
		interaction: PluginLiveCreateInteractionResult,
	): Promise<PluginLiveMintEphemeralTokenResult> {
		try {
			return await this.#broker.mintLiveEphemeralToken({
				interactionId: interaction.interactionId,
				maxDurationSeconds: input.maxDurationSeconds,
				providerId: interaction.providerId,
			});
		} catch (error) {
			await this.#cancelCreatedInteraction(interaction);
			throw new RealtimeSessionError("TOKEN_MINT_FAILED", "Realtime token mint failed.", {
				cause: error,
			});
		}
	}

	async #cancelCreatedInteraction(interaction: PluginLiveCreateInteractionResult): Promise<void> {
		for (let attempt = 0; attempt < 2; attempt += 1) {
			try {
				const result = await this.#broker.cancelLiveInteraction({
					interactionId: interaction.interactionId,
					providerId: interaction.providerId,
				});
				if (result.cancelled) return;
			} catch (error) {
				if (isTerminalCancelError(error)) return;
			}
		}
	}

	#requireSession(realtimeSessionId: string): InternalSession {
		if (!REALTIME_SESSION_ID_PATTERN.test(realtimeSessionId)) {
			throw new RealtimeSessionError("SESSION_NOT_FOUND", "Realtime session not found.");
		}
		const session = this.#sessions.get(realtimeSessionId);
		if (session === undefined) {
			throw new RealtimeSessionError("SESSION_NOT_FOUND", "Realtime session not found.");
		}
		return session;
	}
}
