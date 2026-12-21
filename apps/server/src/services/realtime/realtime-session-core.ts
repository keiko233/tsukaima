import type {
	LiveTransportKind,
	RealtimeSessionCreateInput,
	RealtimeSessionSummary,
	RealtimeSessionTicket,
	RealtimeStopSessionOutput,
	RealtimeUsageSnapshot,
} from "@tsukaima/contracts";
import type { AuthChain, AuthChatKind, AuthPrincipalKind, ModelUsageLedger } from "@tsukaima/core";
import type {
	AuditEntry,
	PluginLiveCancelInteractionRequest,
	PluginLiveCancelInteractionResult,
	PluginLiveCreateInteractionRequest,
	PluginLiveCreateInteractionResult,
	PluginLiveInteractionTool,
	PluginLiveMintEphemeralTokenRequest,
	PluginLiveMintEphemeralTokenResult,
	PluginLiveOpenServerWebSocketRequest,
	PluginLiveRevokeEphemeralTokenRequest,
	PluginLiveRevokeEphemeralTokenResult,
	PluginLiveServerWebSocket,
	PluginModelInfo,
	PluginModelQuery,
} from "@tsukaima/sdk";
import type { RealtimeUsageTracker } from "./realtime-usage-tracker.ts";
import type { RealtimeUsageBillingMode, RealtimeUsageRateTable } from "./realtime-usage-tracker.ts";

export const REALTIME_CONTROL_WS_PATH = "/ws/realtime/session";
export const REALTIME_DEFAULT_MAX_CONCURRENT_SESSIONS = 1;
export const REALTIME_DEFAULT_TOKEN_MINTS_PER_MINUTE = 5;
export const REALTIME_TOKEN_MINT_WINDOW_MS = 60_000;
export const REALTIME_DEFAULT_SYSTEM_INSTRUCTION =
	"You are Tsukaima's realtime co-pilot. Help the operator observe and operate the selected device target using the available realtime tools, and stay concise and grounded in what you can verify.";
export const REALTIME_VOICE_ONLY_SYSTEM_INSTRUCTION =
	"You are Tsukaima's realtime voice co-pilot running in voice-only mode with no bound device target. Do not claim you can see a screen or invoke device tools; help the operator verbally and concisely.";

export const REALTIME_SESSION_ID_PATTERN = /^rtc_[0-9a-f]{24}$/u;
export const REALTIME_SESSION_ID_BYTES = 12;
export const REALTIME_TEARDOWN_TOKEN_BYTES = 32;
const AUDIT_ACTOR_KIND = "user";
const AUDIT_TARGET_KIND = "realtime-session";
const TERMINAL_CANCEL_ERROR_CODES = new Set(["LIVE_AUTH_FAILED", "LIVE_ABORTED"]);

export type RealtimeSessionErrorCode =
	| "SESSION_NOT_FOUND"
	| "SESSION_EXPIRED"
	| "MAX_CONCURRENT_SESSIONS"
	| "TOKEN_RATE_LIMITED"
	| "MODEL_UNAVAILABLE"
	| "TOKEN_MINT_FAILED"
	| "INTERACTION_CREATE_FAILED"
	| "SESSION_INVALID"
	| "TARGET_UNAVAILABLE";

export class RealtimeSessionError extends Error {
	readonly code: RealtimeSessionErrorCode;
	override readonly cause: unknown;

	constructor(
		code: RealtimeSessionErrorCode,
		message: string,
		options?: { readonly cause?: unknown },
	) {
		super(message);
		this.name = "RealtimeSessionError";
		this.code = code;
		this.cause = options?.cause;
	}
}

export type RealtimeSessionStopReason =
	| "stop"
	| "supersede"
	| "beacon"
	| "zombie_reaper"
	| "hard_deadline"
	| "ws_disconnect"
	| "shutdown";

export interface RealtimeSessionStopOptions {
	readonly orphaned?: boolean | undefined;
	readonly reason?: RealtimeSessionStopReason | undefined;
}

export interface RealtimeSessionStopInfo {
	readonly orphaned: boolean;
	readonly reason: RealtimeSessionStopReason;
	readonly targetId: string | null;
}

export interface RealtimeSessionStopResult extends RealtimeStopSessionOutput {
	readonly usage?: RealtimeUsageSnapshot | undefined;
}

export interface RealtimeSessionCaller {
	readonly chatKind?: AuthChatKind | undefined;
	readonly isAdmin?: boolean | undefined;
	readonly operatorId: string;
	readonly principalKind?: AuthPrincipalKind | undefined;
}

export type RealtimeSessionCallerInput = RealtimeSessionCaller | string;

export interface RealtimeSessionModelBroker {
	cancelLiveInteraction(
		request: PluginLiveCancelInteractionRequest,
	): Promise<PluginLiveCancelInteractionResult>;
	createLiveInteraction(
		request: PluginLiveCreateInteractionRequest,
	): Promise<PluginLiveCreateInteractionResult>;
	listModels(query?: PluginModelQuery): Promise<readonly PluginModelInfo[]>;
	mintLiveEphemeralToken(
		request: PluginLiveMintEphemeralTokenRequest,
	): Promise<PluginLiveMintEphemeralTokenResult>;
	openLiveServerWebSocket(
		request: PluginLiveOpenServerWebSocketRequest,
	): Promise<PluginLiveServerWebSocket>;
	revokeLiveEphemeralToken(
		request: PluginLiveRevokeEphemeralTokenRequest,
	): Promise<PluginLiveRevokeEphemeralTokenResult>;
}

export interface RealtimeSessionLeasePort {
	releaseAll?(): number;
	releaseByOwner(ownerId: string): number;
}

export interface RealtimeSessionPromptInput {
	readonly conversationId: string;
	readonly modelId: string;
	readonly providerId: string;
	readonly targetId: string | null;
}

export interface RealtimeSessionPromptContext {
	readonly baseInstruction: string;
	readonly memorySnapshotXml?: string | undefined;
	readonly personaName?: string | undefined;
}

export type RealtimeSessionPromptResolver = (
	input: RealtimeSessionPromptInput,
	authChain?: AuthChain,
) => RealtimeSessionPromptContext | Promise<RealtimeSessionPromptContext>;

export interface RealtimeSessionScheduler {
	clearInterval(handle: unknown): void;
	setInterval(callback: () => void, intervalMs: number): unknown;
}

export interface RealtimeSessionManagerOptions {
	readonly audit?: ((entry: AuditEntry) => Promise<void> | void) | undefined;
	readonly broker: RealtimeSessionModelBroker;
	readonly leaseManager?: RealtimeSessionLeasePort | undefined;
	readonly ledger?: ModelUsageLedger | undefined;
	readonly maxConcurrentSessions?: number | undefined;
	readonly maxTokenMintsPerMinute?: number | undefined;
	readonly now?: (() => number) | undefined;
	readonly onSessionStopped?:
		| ((realtimeSessionId: string, info: RealtimeSessionStopInfo) => Promise<void> | void)
		| undefined;
	readonly pendingApprovalFor?:
		| ((realtimeSessionId: string) => RealtimeSessionSummary["pendingApproval"])
		| undefined;
	readonly promptContext?: RealtimeSessionPromptResolver | undefined;
	readonly randomBytes?: ((size: number) => Uint8Array) | undefined;
	readonly rates?: RealtimeUsageRateTable | undefined;
	readonly reaperIntervalMs?: number | undefined;
	readonly scheduler?: RealtimeSessionScheduler | undefined;
	readonly tools?: readonly PluginLiveInteractionTool[] | undefined;
	readonly tokenMintWindowMs?: number | undefined;
	readonly usageBillingMode?: RealtimeUsageBillingMode | undefined;
	readonly verifyTarget?: ((targetId: string) => Promise<void>) | undefined;
	readonly zombieTimeoutMs?: number | undefined;
}

export interface RealtimeSessionHandle {
	readonly authChain: AuthChain;
	readonly capabilities: RealtimeSessionTicket["capabilities"];
	readonly conversationId: string;
	readonly createdAtMs: number;
	readonly hardDeadlineAtMs: number;
	readonly interactionId: string;
	readonly modelId: string;
	readonly operatorId: string;
	readonly providerId: string;
	readonly realtimeSessionId: string;
	readonly targetId: string | null;
	readonly transport: LiveTransportKind;
	readonly usageTracker: RealtimeUsageTracker;
}

export interface InternalRealtimeSession extends RealtimeSessionHandle {
	authToken: string;
	authTokenExpiresAt: string;
	readonly input: RealtimeSessionCreateInput;
	readonly teardownToken: string;
	readonly tokens: string[];
	readonly webrtcEndpointUrl: string | undefined;
	controlAttached?: boolean | undefined;
	lastActivityAtMs: number;
	stopPromise?: Promise<RealtimeSessionStopResult> | undefined;
}

export interface TokenMintReservation {
	readonly id: number;
	readonly atMs: number;
}

export interface CancelAttemptResult {
	readonly attempts: number;
	readonly cancelled: boolean;
	readonly fallbackUsed: boolean;
}

export interface StopTeardown extends CancelAttemptResult {
	readonly auditErrors: readonly string[];
	readonly leaseCount: number;
	readonly revokedTokens: number;
}

export function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function errorCode(error: unknown): string | undefined {
	if (!isRecord(error) || typeof error.code !== "string") return undefined;
	return /^[A-Z0-9_]{1,64}$/u.test(error.code) ? error.code : undefined;
}

export function isTerminalCancelError(error: unknown): boolean {
	const code = errorCode(error);
	return code !== undefined && TERMINAL_CANCEL_ERROR_CODES.has(code);
}

export function normalizeCaller(
	caller: RealtimeSessionCallerInput | undefined,
): RealtimeSessionCaller {
	if (typeof caller === "string") {
		return { operatorId: caller.trim() || "operator" };
	}
	const operatorId = caller?.operatorId.trim() || "operator";
	return {
		...(caller?.chatKind === undefined ? {} : { chatKind: caller.chatKind }),
		...(caller?.isAdmin === undefined ? {} : { isAdmin: caller.isAdmin }),
		operatorId,
		...(caller?.principalKind === undefined ? {} : { principalKind: caller.principalKind }),
	};
}

export function normalizeMintLimit(value: number | undefined): number {
	return Math.max(1, Math.trunc(value ?? REALTIME_DEFAULT_TOKEN_MINTS_PER_MINUTE));
}

export function normalizeConcurrency(value: number | undefined): number {
	return Math.max(1, Math.trunc(value ?? REALTIME_DEFAULT_MAX_CONCURRENT_SESSIONS));
}

export function toHex(bytes: Uint8Array): string {
	return Buffer.from(bytes).toString("hex");
}

/**
 * Small read-only Set view so a frozen `AuthChain` cannot be widened by mutating its capability
 * or tool sets after the session has been created.
 */
class FrozenReadonlySet<T> implements ReadonlySet<T> {
	readonly #values: ReadonlySet<T>;

	constructor(values: Iterable<T>) {
		this.#values = new Set(values);
	}

	get size(): number {
		return this.#values.size;
	}

	get [Symbol.toStringTag](): string {
		return "ReadonlySet";
	}

	has(value: T): boolean {
		return this.#values.has(value);
	}

	entries(): SetIterator<[T, T]> {
		return this.#values.entries();
	}

	forEach(callbackfn: (value: T, value2: T, set: ReadonlySet<T>) => void, thisArg?: unknown): void {
		for (const value of this.#values) callbackfn.call(thisArg, value, value, this);
	}

	keys(): SetIterator<T> {
		return this.#values.keys();
	}

	values(): SetIterator<T> {
		return this.#values.values();
	}

	[Symbol.iterator](): SetIterator<T> {
		return this.#values[Symbol.iterator]();
	}
}

export function freezeAuthChain(chain: AuthChain): AuthChain {
	const principal = Object.freeze({ ...chain.principal });
	const lineage = Object.freeze(chain.lineage.map((entry) => Object.freeze({ ...entry })));
	return Object.freeze({
		...chain,
		deniedCapabilities: Object.freeze(new FrozenReadonlySet(chain.deniedCapabilities)),
		deniedTools: Object.freeze(new FrozenReadonlySet(chain.deniedTools)),
		effectiveCapabilities: Object.freeze(new FrozenReadonlySet(chain.effectiveCapabilities)),
		inheritedHooks: Object.freeze([...chain.inheritedHooks]),
		lineage,
		principal,
	});
}

export class RealtimeTokenMintLimiter {
	readonly #history = new Map<string, TokenMintReservation[]>();
	readonly #maxMints: number;
	readonly #now: () => number;
	readonly #windowMs: number;
	#nextId = 0;

	constructor(options: {
		readonly maxMints: number;
		readonly now: () => number;
		readonly windowMs: number;
	}) {
		this.#maxMints = options.maxMints;
		this.#now = options.now;
		this.#windowMs = options.windowMs;
	}

	reserve(operatorId: string): TokenMintReservation {
		const nowMs = this.#now();
		const cutoff = nowMs - this.#windowMs;
		const active = (this.#history.get(operatorId) ?? []).filter((entry) => entry.atMs > cutoff);
		if (active.length >= this.#maxMints) {
			this.#history.set(operatorId, active);
			throw new RealtimeSessionError(
				"TOKEN_RATE_LIMITED",
				`Realtime token mint rate limit (${this.#maxMints}/min) exceeded.`,
			);
		}
		const reservation: TokenMintReservation = { atMs: nowMs, id: ++this.#nextId };
		active.push(reservation);
		this.#history.set(operatorId, active);
		return reservation;
	}

	release(operatorId: string, reservation: TokenMintReservation): void {
		const active = this.#history.get(operatorId);
		if (active === undefined) return;
		const remaining = active.filter((entry) => entry.id !== reservation.id);
		if (remaining.length === 0) this.#history.delete(operatorId);
		else this.#history.set(operatorId, remaining);
	}
}

export async function auditRealtimeSessionEvent(
	audit: RealtimeSessionManagerOptions["audit"],
	action: string,
	input: {
		readonly actorId: string;
		readonly payload: Record<string, unknown>;
		readonly reason?: string | undefined;
		readonly result: AuditEntry["result"];
		readonly targetId: string;
	},
): Promise<void> {
	if (audit === undefined) return;
	try {
		await audit({
			action,
			actorId: input.actorId,
			actorKind: AUDIT_ACTOR_KIND,
			payload: input.payload,
			...(input.reason === undefined ? {} : { reason: input.reason }),
			result: input.result,
			targetId: input.targetId,
			targetKind: AUDIT_TARGET_KIND,
		});
	} catch {}
}
