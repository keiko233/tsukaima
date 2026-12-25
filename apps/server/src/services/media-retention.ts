import type { TsukaimaDatabase } from "@tsukaima/db";
import type { AuditEntry } from "@tsukaima/sdk";
import type { Logger } from "../logging.ts";
import { findReferencedMedia } from "./media-references.ts";
import type { MediaService } from "./media-service.ts";

const DEFAULT_INTERVAL_MS = 24 * 60 * 60 * 1_000;
const DEFAULT_INITIAL_DELAY_MS = 10 * 60 * 1_000;

export interface MediaRetentionResult {
	readonly deleted: number;
	readonly freedBytes: number;
	/** Expired media a durable record still uses; it is now kept permanently. */
	readonly kept: number;
}

export interface MediaRetentionServiceOptions {
	readonly audit?: (entry: AuditEntry) => Promise<void> | void;
	readonly database: () => TsukaimaDatabase | undefined;
	readonly initialDelayMs?: number;
	readonly intervalMs?: number;
	readonly logger: Logger;
	readonly media: () => Pick<MediaService, "deleteExpired" | "keep" | "listExpired">;
	readonly now?: () => number;
	readonly pluginDatabaseDir: string;
}

/**
 * Deletes media whose `expiresAt` has passed. Only media stored with an expiry is ever considered,
 * and an expired row that a message, sticker, memory, or any other durable record uses is kept.
 */
export class MediaRetentionService {
	readonly #logger: Logger;
	readonly #options: MediaRetentionServiceOptions;
	#inFlight: Promise<MediaRetentionResult | undefined> | undefined;
	#abort: AbortController | undefined;
	#timer: ReturnType<typeof setTimeout> | undefined;

	constructor(options: MediaRetentionServiceOptions) {
		this.#options = options;
		this.#logger = options.logger.child("tsukaima::server::media-retention");
	}

	start(): void {
		if (this.#abort !== undefined) return;
		this.#abort = new AbortController();
		this.#schedule(this.#options.initialDelayMs ?? DEFAULT_INITIAL_DELAY_MS);
	}

	/** Resolves once a running pass has stopped touching the databases. */
	async stop(): Promise<void> {
		this.#abort?.abort();
		this.#abort = undefined;
		clearTimeout(this.#timer);
		this.#timer = undefined;
		await this.#inFlight;
	}

	async runNow(): Promise<MediaRetentionResult | undefined> {
		const signal = this.#abort?.signal;
		this.#inFlight ??= this.#sweep(signal)
			.catch((error: unknown) => {
				if (signal?.aborted === true) return undefined;
				this.#logger.warn("media retention failed", {
					error: error instanceof Error ? error.message : String(error),
				});
				return undefined;
			})
			.finally(() => {
				this.#inFlight = undefined;
			});
		return await this.#inFlight;
	}

	#schedule(delayMs: number): void {
		this.#timer = setTimeout(() => {
			void this.runNow().then(() => {
				if (this.#abort !== undefined)
					this.#schedule(this.#options.intervalMs ?? DEFAULT_INTERVAL_MS);
			});
		}, delayMs);
		this.#timer.unref?.();
	}

	async #sweep(signal: AbortSignal | undefined): Promise<MediaRetentionResult | undefined> {
		const database = this.#options.database();
		if (database === undefined) return undefined;
		const media = this.#options.media();
		const expired = await media.listExpired(this.#options.now?.() ?? Date.now());
		if (expired.length === 0) return { deleted: 0, freedBytes: 0, kept: 0 };
		const referenced = await findReferencedMedia({
			candidates: expired,
			domain: database.$client,
			pluginDatabaseDir: this.#options.pluginDatabaseDir,
			...(signal === undefined ? {} : { signal }),
		});
		let deleted = 0;
		let freedBytes = 0;
		let kept = 0;
		for (const stored of expired) {
			if (referenced.has(stored.id)) {
				await media.keep(stored.id);
				kept += 1;
			} else if (await media.deleteExpired(stored)) {
				deleted += 1;
				freedBytes += stored.sizeBytes;
			}
		}
		const result = { deleted, freedBytes, kept };
		if (deleted > 0) {
			await this.#options.audit?.({
				action: "media.expire",
				actorKind: "system",
				payload: result,
				result: "ok",
				targetKind: "media",
			});
		}
		this.#logger.info("media retention completed", { ...result });
		return result;
	}
}
