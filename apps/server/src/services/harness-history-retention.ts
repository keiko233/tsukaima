import {
	compactHarnessHistory,
	DEFAULT_HARNESS_HISTORY_MIN_IMAGE_BYTES,
	type CompactHarnessHistoryResult,
	type EpisodeArchiverPort,
} from "@tsukaima/core";
import type { TsukaimaDatabase } from "@tsukaima/db";
import type { Logger } from "../logging.ts";

// Run every 6 hours (down from 24h) so superseded log entries and any residual inline media in
// released or abandoned-lease logs are reclaimed promptly without waiting a full day.
export const DEFAULT_HARNESS_HISTORY_RETENTION_INTERVAL_MS = 6 * 60 * 60 * 1_000;
export const DEFAULT_HARNESS_HISTORY_RETENTION_INITIAL_DELAY_MS = 5 * 60 * 1_000;

export interface HarnessHistoryRetentionServiceOptions {
	readonly database: () => TsukaimaDatabase | undefined;
	readonly episodeArchiver?: () => EpisodeArchiverPort | undefined;
	readonly initialDelayMs?: number;
	readonly intervalMs?: number;
	readonly logger: Logger;
	readonly minImageBytes?: number;
}

export class HarnessHistoryRetentionService {
	readonly #database: () => TsukaimaDatabase | undefined;
	readonly #episodeArchiver: (() => EpisodeArchiverPort | undefined) | undefined;
	readonly #initialDelayMs: number;
	readonly #intervalMs: number;
	readonly #logger: Logger;
	readonly #minImageBytes: number;
	#startupTimer: ReturnType<typeof setTimeout> | undefined;
	#timer: ReturnType<typeof setInterval> | undefined;
	#running = false;
	#started = false;
	#lastResult: CompactHarnessHistoryResult | undefined;

	constructor(options: HarnessHistoryRetentionServiceOptions) {
		this.#database = options.database;
		this.#episodeArchiver = options.episodeArchiver;
		this.#initialDelayMs = Math.max(
			0,
			options.initialDelayMs ?? DEFAULT_HARNESS_HISTORY_RETENTION_INITIAL_DELAY_MS,
		);
		this.#intervalMs = Math.max(
			0,
			options.intervalMs ?? DEFAULT_HARNESS_HISTORY_RETENTION_INTERVAL_MS,
		);
		this.#logger = options.logger.child("tsukaima::server::harness-history-retention");
		this.#minImageBytes = options.minImageBytes ?? DEFAULT_HARNESS_HISTORY_MIN_IMAGE_BYTES;
	}

	get enabled(): boolean {
		return this.#intervalMs > 0;
	}

	get running(): boolean {
		return this.#timer !== undefined || this.#startupTimer !== undefined;
	}

	get lastResult(): CompactHarnessHistoryResult | undefined {
		return this.#lastResult;
	}

	start(): void {
		if (!this.enabled || this.#started) return;
		this.#started = true;
		const begin = () => {
			if (!this.#started) return;
			void this.runNow();
			this.#timer = setInterval(() => {
				void this.runNow();
			}, this.#intervalMs);
			this.#timer.unref?.();
			this.#logger.info("harness history retention scheduled", {
				intervalMs: this.#intervalMs,
				minImageBytes: this.#minImageBytes,
			});
		};
		if (this.#initialDelayMs === 0) {
			begin();
			return;
		}
		this.#startupTimer = setTimeout(() => {
			this.#startupTimer = undefined;
			begin();
		}, this.#initialDelayMs);
		this.#startupTimer.unref?.();
	}

	async stop(): Promise<void> {
		if (this.#startupTimer !== undefined) {
			clearTimeout(this.#startupTimer);
			this.#startupTimer = undefined;
		}
		if (this.#timer !== undefined) {
			clearInterval(this.#timer);
			this.#timer = undefined;
		}
		this.#started = false;
		while (this.#running) {
			await new Promise((resolve) => setTimeout(resolve, 10));
		}
	}

	async runNow(): Promise<CompactHarnessHistoryResult | undefined> {
		if (this.#running) return undefined;
		const database = this.#database();
		if (database === undefined) return undefined;
		this.#running = true;
		try {
			const archiver = this.#episodeArchiver?.();
			const result = await compactHarnessHistory(database, {
				...(archiver === undefined ? {} : { episodeArchiver: archiver }),
				minImageBytes: this.#minImageBytes,
				pruneBeforeSnapshot: true,
				requireSnapshot: true,
				skipActive: true,
			});
			this.#lastResult = result;
			if (result.snapshotsUpdated > 0 || result.entriesUpdated > 0 || result.entriesPruned > 0) {
				this.#logger.info("harness history retention completed", { ...result });
			}
			return result;
		} catch (error) {
			this.#logger.warn("harness history retention failed", {
				error: error instanceof Error ? error.message : String(error),
			});
			return undefined;
		} finally {
			this.#running = false;
		}
	}
}
