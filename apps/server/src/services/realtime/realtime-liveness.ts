import { timingSafeEqual } from "node:crypto";
import type {
	RealtimeSessionScheduler,
	RealtimeSessionStopOptions,
	RealtimeSessionStopReason,
} from "./realtime-session-core.ts";

export const REALTIME_HEARTBEAT_INTERVAL_MS = 10_000;
export const REALTIME_ZOMBIE_TIMEOUT_MS = 25_000;
export const REALTIME_REAPER_INTERVAL_MS = 5_000;

const TEARDOWN_TOKEN_PATTERN = /^[0-9a-f]{64}$/u;

export type RealtimeLivenessScheduler = RealtimeSessionScheduler;

const DEFAULT_SCHEDULER: RealtimeLivenessScheduler = {
	clearInterval(handle) {
		clearInterval(handle as ReturnType<typeof setInterval>);
	},
	setInterval(callback, intervalMs) {
		const handle = setInterval(callback, intervalMs);
		handle.unref?.();
		return handle;
	},
};

export interface RealtimeSessionLiveness {
	readonly controlAttached: boolean;
	readonly createdAtMs: number;
	readonly hardDeadlineAtMs: number;
	readonly lastActivityAtMs: number;
	readonly realtimeSessionId: string;
}

export interface RealtimeLivenessDue {
	readonly reason: "hard_deadline" | "zombie_reaper";
	readonly realtimeSessionId: string;
}

export interface RealtimeLivenessStopResult {
	readonly stopped: boolean;
}

export interface RealtimeLivenessPort {
	listSessionLiveness(): readonly RealtimeSessionLiveness[];
	releaseAllLeases?(): number;
	stopSession(
		realtimeSessionId: string,
		options?: RealtimeSessionStopOptions,
	): Promise<RealtimeLivenessStopResult>;
}

export interface RealtimeLivenessReaperOptions {
	readonly now?: (() => number) | undefined;
	readonly port: RealtimeLivenessPort;
	readonly reaperIntervalMs?: number | undefined;
	readonly scheduler?: RealtimeLivenessScheduler | undefined;
	readonly zombieTimeoutMs?: number | undefined;
}

export function dueRealtimeSessions(
	sessions: readonly RealtimeSessionLiveness[],
	nowMs: number,
	zombieTimeoutMs = REALTIME_ZOMBIE_TIMEOUT_MS,
): readonly RealtimeLivenessDue[] {
	const due: RealtimeLivenessDue[] = [];
	for (const session of sessions) {
		if (nowMs >= session.hardDeadlineAtMs) {
			due.push({ reason: "hard_deadline", realtimeSessionId: session.realtimeSessionId });
		} else if (nowMs - session.lastActivityAtMs >= zombieTimeoutMs) {
			due.push({ reason: "zombie_reaper", realtimeSessionId: session.realtimeSessionId });
		}
	}
	return due;
}

/**
 * Verifies an unload beacon token against the session's 256-bit teardown token. Both inputs must
 * be canonical 64-hex strings so the decoders always produce equal-length 32-byte buffers before
 * `timingSafeEqual` runs.
 */
export function constantTimeTeardownTokenMatch(expected: string, candidate: string): boolean {
	if (!TEARDOWN_TOKEN_PATTERN.test(expected) || !TEARDOWN_TOKEN_PATTERN.test(candidate)) {
		return false;
	}
	return timingSafeEqual(Buffer.from(expected, "hex"), Buffer.from(candidate, "hex"));
}

/**
 * Reaps realtime sessions whose hard deadline passed or whose control WebSocket stopped sending
 * heartbeats. Teardown itself is delegated to the manager so revoke, cancel, lease release, and
 * usage finalization stay in one place.
 */
export class RealtimeSessionLivenessReaper {
	readonly #now: () => number;
	readonly #port: RealtimeLivenessPort;
	readonly #reaperIntervalMs: number;
	readonly #scheduler: RealtimeLivenessScheduler;
	readonly #zombieTimeoutMs: number;
	#reaping: Promise<readonly RealtimeLivenessDue[]> | undefined;
	#timer: unknown;

	constructor(options: RealtimeLivenessReaperOptions) {
		this.#now = options.now ?? Date.now;
		this.#port = options.port;
		this.#reaperIntervalMs = Math.max(
			1,
			Math.trunc(options.reaperIntervalMs ?? REALTIME_REAPER_INTERVAL_MS),
		);
		this.#scheduler = options.scheduler ?? DEFAULT_SCHEDULER;
		this.#zombieTimeoutMs = Math.max(
			1,
			Math.trunc(options.zombieTimeoutMs ?? REALTIME_ZOMBIE_TIMEOUT_MS),
		);
	}

	get running(): boolean {
		return this.#timer !== undefined;
	}

	start(): void {
		if (this.#timer !== undefined) return;
		this.#timer = this.#scheduler.setInterval(() => {
			void this.reap();
		}, this.#reaperIntervalMs);
	}

	stop(): void {
		if (this.#timer === undefined) return;
		this.#scheduler.clearInterval(this.#timer);
		this.#timer = undefined;
	}

	reap(): Promise<readonly RealtimeLivenessDue[]> {
		if (this.#reaping !== undefined) return this.#reaping;
		this.#reaping = this.#reapDue().finally(() => {
			this.#reaping = undefined;
		});
		return this.#reaping;
	}

	async shutdown(): Promise<number> {
		this.stop();
		const sessions = [...this.#port.listSessionLiveness()];
		let stopped = 0;
		for (const session of sessions) {
			const result = await this.#port.stopSession(session.realtimeSessionId, {
				orphaned: true,
				reason: "shutdown" satisfies RealtimeSessionStopReason,
			});
			if (result.stopped) stopped += 1;
		}
		this.#port.releaseAllLeases?.();
		return stopped;
	}

	async #reapDue(): Promise<readonly RealtimeLivenessDue[]> {
		const due = dueRealtimeSessions(
			this.#port.listSessionLiveness(),
			this.#now(),
			this.#zombieTimeoutMs,
		);
		const reaped: RealtimeLivenessDue[] = [];
		for (const entry of due) {
			const result = await this.#port.stopSession(entry.realtimeSessionId, {
				orphaned: true,
				reason: entry.reason,
			});
			if (result.stopped) reaped.push(entry);
		}
		return reaped;
	}
}
