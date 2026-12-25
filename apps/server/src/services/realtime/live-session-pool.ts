/**
 * Persistent Gemini Live session pool with frozen preamble hashing,
 * SessionResumptionUpdate tracking, quota cooldowns, and graceful fallback.
 *
 * Literature Basis:
 * - Gemini Live API Reference (`https://docs.cloud.google.com/gemini-enterprise-agent-platform/reference/models/live-api`):
 *   changing `tools` or `system_instruction` invalidates prefix cache; `SessionResumptionUpdate`
 *   provides resumable session checkpoints across WebSocket reconnects.
 * - OpenAI Skydive (Dec 2026): persistent continuous visual-audio sessions avoid per-step
 *   cold-start handshake latency.
 */
import { createHash } from "node:crypto";

export interface LiveSessionResumptionState {
	readonly handle: string;
	readonly resumable: boolean;
	readonly updatedAtMs: number;
}

export interface LiveDeviceSessionKey {
	readonly ownerId: string;
	readonly ownerKind: "goal" | "copilot";
	readonly targetId: string | null;
}

export interface LivePreambleDescriptor {
	readonly actionReliabilityMode: "duplex_collab" | "deterministic_agent";
	readonly enableVideo: boolean;
	readonly modelId: string;
	readonly providerId: string;
	readonly systemInstruction: string;
	readonly tools: readonly unknown[];
}

export interface ManagedLiveConnection {
	close(reason: string): Promise<void>;
	readonly connected: boolean;
	readonly interactionId: string;
	readonly modelId: string;
	readonly providerId: string;
	reconnect?(resumptionHandle?: string): Promise<void>;
}

export interface LiveSessionFactory {
	create(
		descriptor: LivePreambleDescriptor,
		options: { readonly resumptionHandle?: string | undefined; readonly signal: AbortSignal },
	): Promise<ManagedLiveConnection>;
}

export interface AcquiredLiveDeviceSession {
	readonly connection: ManagedLiveConnection;
	markUnhealthy(reason: string): void;
	readonly preambleHash: string;
	recordResumptionUpdate(handle: string, resumable: boolean): void;
	release(options?: { readonly evict?: boolean | undefined }): Promise<void>;
	readonly resumptionState: LiveSessionResumptionState | undefined;
	readonly reused: boolean;
}

export interface LiveDeviceSessionPoolOptions {
	readonly factory: LiveSessionFactory;
	readonly hardDeadlineMs?: number | undefined;
	readonly idleTtlMs?: number | undefined;
	readonly maxReconnectAttempts?: number | undefined;
	readonly maxSessions?: number | undefined;
	readonly now?: (() => number) | undefined;
	readonly quotaCooldownMs?: number | undefined;
}

interface PooledEntry {
	connection: ManagedLiveConnection;
	createdAtMs: number;
	descriptor: LivePreambleDescriptor;
	inUse: boolean;
	keyStr: string;
	lastUsedAtMs: number;
	preambleHash: string;
	resumptionState: LiveSessionResumptionState | undefined;
	unhealthyReason: string | undefined;
}

const DEFAULT_IDLE_TTL_MS = 45_000;
const DEFAULT_HARD_DEADLINE_MS = 900_000;
const DEFAULT_MAX_SESSIONS = 4;
const DEFAULT_QUOTA_COOLDOWN_MS = 60_000;
const DEFAULT_MAX_RECONNECT_ATTEMPTS = 3;

function canonicalJson(value: unknown): string {
	if (value === null || typeof value !== "object") return JSON.stringify(value);
	if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item)).join(",")}]`;
	const record = value as Record<string, unknown>;
	const keys = Object.keys(record).toSorted();
	return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(record[k])}`).join(",")}}`;
}

export function computeLivePreambleHash(descriptor: LivePreambleDescriptor): string {
	return createHash("sha256").update(canonicalJson(descriptor)).digest("hex").slice(0, 32);
}

export function extractSessionResumptionUpdate(
	event: Record<string, unknown>,
	nowMs = Date.now(),
): LiveSessionResumptionState | undefined {
	const raw =
		(event.sessionResumptionUpdate as Record<string, unknown> | undefined) ??
		(event.session_resumption_update as Record<string, unknown> | undefined);
	if (raw === undefined || typeof raw !== "object" || raw === null) return undefined;
	const handle =
		typeof raw.newHandle === "string"
			? raw.newHandle.trim()
			: typeof raw.new_handle === "string"
				? raw.new_handle.trim()
				: typeof raw.handle === "string"
					? raw.handle.trim()
					: "";
	if (handle.length === 0) return undefined;
	const resumable = raw.resumable !== false;
	return { handle, resumable, updatedAtMs: nowMs };
}

function formatKey(key: LiveDeviceSessionKey): string {
	return `${key.ownerKind}:${key.ownerId}:${key.targetId ?? "none"}`;
}

function quotaKey(providerId: string, modelId: string): string {
	return `${providerId}::${modelId}`;
}

export class LiveDeviceSessionPool {
	readonly #entries = new Map<string, PooledEntry>();
	readonly #factory: LiveSessionFactory;
	readonly #hardDeadlineMs: number;
	readonly #idleTtlMs: number;
	readonly #maxReconnectAttempts: number;
	readonly #maxSessions: number;
	readonly #now: () => number;
	readonly #quotaCooldownMs: number;
	readonly #quotaCooldownUntil = new Map<string, number>();

	constructor(options: LiveDeviceSessionPoolOptions) {
		this.#factory = options.factory;
		this.#idleTtlMs = Math.max(1_000, Math.trunc(options.idleTtlMs ?? DEFAULT_IDLE_TTL_MS));
		this.#hardDeadlineMs = Math.max(
			this.#idleTtlMs,
			Math.trunc(options.hardDeadlineMs ?? DEFAULT_HARD_DEADLINE_MS),
		);
		this.#maxSessions = Math.max(1, Math.trunc(options.maxSessions ?? DEFAULT_MAX_SESSIONS));
		this.#quotaCooldownMs = Math.max(
			1_000,
			Math.trunc(options.quotaCooldownMs ?? DEFAULT_QUOTA_COOLDOWN_MS),
		);
		this.#maxReconnectAttempts = Math.max(
			1,
			Math.trunc(options.maxReconnectAttempts ?? DEFAULT_MAX_RECONNECT_ATTEMPTS),
		);
		this.#now = options.now ?? Date.now;
	}

	get size(): number {
		return this.#entries.size;
	}

	markQuotaExhausted(providerId: string, modelId: string): void {
		this.#quotaCooldownUntil.set(
			quotaKey(providerId, modelId),
			this.#now() + this.#quotaCooldownMs,
		);
	}

	isInQuotaCooldown(providerId: string, modelId: string): boolean {
		const until = this.#quotaCooldownUntil.get(quotaKey(providerId, modelId));
		if (until === undefined) return false;
		if (this.#now() >= until) {
			this.#quotaCooldownUntil.delete(quotaKey(providerId, modelId));
			return false;
		}
		return true;
	}

	async reapExpired(): Promise<number> {
		const nowMs = this.#now();
		let reaped = 0;
		for (const [keyStr, entry] of this.#entries) {
			if (entry.inUse) continue;
			const idleExpired = nowMs - entry.lastUsedAtMs >= this.#idleTtlMs;
			const hardExpired = nowMs - entry.createdAtMs >= this.#hardDeadlineMs;
			if (idleExpired || hardExpired || entry.unhealthyReason !== undefined) {
				this.#entries.delete(keyStr);
				await entry.connection.close(hardExpired ? "hard_deadline" : "idle_ttl").catch(() => {});
				reaped += 1;
			}
		}
		return reaped;
	}

	async acquire(input: {
		readonly descriptor: LivePreambleDescriptor;
		readonly key: LiveDeviceSessionKey;
		readonly signal: AbortSignal;
	}): Promise<AcquiredLiveDeviceSession> {
		if (this.isInQuotaCooldown(input.descriptor.providerId, input.descriptor.modelId)) {
			throw new Error("live_quota_cooldown_active");
		}
		await this.reapExpired();

		const keyStr = formatKey(input.key);
		const preambleHash = computeLivePreambleHash(input.descriptor);
		const existing = this.#entries.get(keyStr);
		const nowMs = this.#now();

		if (
			existing !== undefined &&
			!existing.inUse &&
			existing.unhealthyReason === undefined &&
			existing.preambleHash === preambleHash &&
			nowMs - existing.createdAtMs < this.#hardDeadlineMs
		) {
			if (existing.connection.connected) {
				existing.inUse = true;
				existing.lastUsedAtMs = nowMs;
				return this.#wrapLease(existing, true);
			}
			if (
				existing.resumptionState?.resumable === true &&
				existing.connection.reconnect !== undefined
			) {
				let reconnected = false;
				for (let attempt = 0; attempt < this.#maxReconnectAttempts; attempt += 1) {
					try {
						await existing.connection.reconnect(existing.resumptionState.handle);
						if (existing.connection.connected) {
							reconnected = true;
							break;
						}
					} catch {}
				}
				if (reconnected) {
					existing.inUse = true;
					existing.lastUsedAtMs = this.#now();
					return this.#wrapLease(existing, true);
				}
			}
		}

		let resumeHandle: string | undefined;
		if (existing !== undefined) {
			if (existing.preambleHash === preambleHash && existing.resumptionState?.resumable === true) {
				resumeHandle = existing.resumptionState.handle;
			}
			this.#entries.delete(keyStr);
			await existing.connection.close("rotated").catch(() => {});
		}

		while (this.#entries.size >= this.#maxSessions) {
			const oldestKey = this.#entries.keys().next().value;
			if (oldestKey === undefined) break;
			const evicted = this.#entries.get(oldestKey);
			this.#entries.delete(oldestKey);
			if (evicted !== undefined) {
				await evicted.connection.close("pool_evicted").catch(() => {});
			}
		}

		const connection = await this.#factory.create(input.descriptor, {
			...(resumeHandle === undefined ? {} : { resumptionHandle: resumeHandle }),
			signal: input.signal,
		});
		const created: PooledEntry = {
			connection,
			createdAtMs: this.#now(),
			descriptor: input.descriptor,
			inUse: true,
			keyStr,
			lastUsedAtMs: this.#now(),
			preambleHash,
			resumptionState: undefined,
			unhealthyReason: undefined,
		};
		this.#entries.set(keyStr, created);
		return this.#wrapLease(created, false);
	}

	async evict(key: LiveDeviceSessionKey, reason: string): Promise<void> {
		const keyStr = formatKey(key);
		const entry = this.#entries.get(keyStr);
		if (entry === undefined) return;
		this.#entries.delete(keyStr);
		await entry.connection.close(reason).catch(() => {});
	}

	async shutdown(): Promise<void> {
		const entries = [...this.#entries.values()];
		this.#entries.clear();
		await Promise.allSettled(entries.map((e) => e.connection.close("pool_shutdown")));
	}

	#wrapLease(entry: PooledEntry, reused: boolean): AcquiredLiveDeviceSession {
		let released = false;
		return {
			connection: entry.connection,
			markUnhealthy: (reason: string) => {
				entry.unhealthyReason = reason;
			},
			preambleHash: entry.preambleHash,
			recordResumptionUpdate: (handle: string, resumable: boolean) => {
				entry.resumptionState = { handle, resumable, updatedAtMs: this.#now() };
			},
			release: async (options) => {
				if (released) return;
				released = true;
				entry.inUse = false;
				entry.lastUsedAtMs = this.#now();
				if (options?.evict === true || entry.unhealthyReason !== undefined) {
					this.#entries.delete(entry.keyStr);
					await entry.connection.close(entry.unhealthyReason ?? "evicted").catch(() => {});
				}
			},
			get resumptionState() {
				return entry.resumptionState;
			},
			reused,
		};
	}
}
