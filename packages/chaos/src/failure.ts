import type { HarnessPersistence } from "@tanstack/ai-harness";
import {
	defineAIPersistence,
	type LogEntry,
	type LogRecord,
	type LogSnapshot,
	type LogStore,
	type MetadataStore,
	type OfferedInput,
	type OfferResult,
	type OrphanedLog,
	type SessionIndexEntry,
	type SessionIndexKey,
	type SessionIndexListOptions,
	type SessionIndexPage,
	type SessionIndexStore,
} from "@tanstack/ai-persistence";
import type { TsukaimaPersistenceBundle } from "@tsukaima/core";

export class TransientFailure extends Error {
	constructor(message = "Injected transient durable storage failure") {
		super(message);
		this.name = "TransientFailure";
	}
}

export class DurableFailure extends Error {
	constructor(
		message: string,
		options?: {
			readonly cause?: unknown;
		},
	) {
		super(message, options);
		this.name = "DurableFailure";
	}
}

export type TransientFailureScheduler = (operation: string) => boolean;

export interface TransientPersistenceOptions {
	readonly fail?: TransientFailureScheduler | undefined;
	readonly maxRetries?: number | undefined;
}

const DEFAULT_MAX_RETRIES = 3;

async function executeWithFaultInjection<T>(
	operation: string,
	run: () => Promise<T>,
	options: {
		readonly fail: TransientFailureScheduler | undefined;
		readonly maxRetries: number;
	},
): Promise<T> {
	let attempt = 0;
	let lastError: unknown;
	while (attempt < options.maxRetries) {
		if (options.fail?.(operation)) {
			lastError = new TransientFailure(`Injected transient failure during ${operation}`);
			attempt += 1;
			continue;
		}
		try {
			return await run();
		} catch (error) {
			if (error instanceof TransientFailure) {
				lastError = error;
				attempt += 1;
				continue;
			}
			throw error;
		}
	}
	throw new DurableFailure(`Durable operation failed: ${operation}`, { cause: lastError });
}

export class TransientLogStore implements LogStore {
	readonly #inner: LogStore;
	readonly #fail: TransientFailureScheduler | undefined;
	readonly #maxRetries: number;

	constructor(inner: LogStore, options: TransientPersistenceOptions = {}) {
		this.#inner = inner;
		this.#fail = options.fail;
		this.#maxRetries = options.maxRetries ?? DEFAULT_MAX_RETRIES;
	}

	async append(batch: {
		logId: string;
		seq: number;
		epoch: number;
		records: ReadonlyArray<LogRecord>;
		consumes?: ReadonlyArray<string>;
	}): Promise<void> {
		await this.#run("append", () => this.#inner.append(batch));
	}

	async read(query: { logId: string; after?: number; limit?: number }): Promise<Array<LogEntry>> {
		return await this.#run("read", () => this.#inner.read(query));
	}

	subscribe(watch: { logId: string; listener: () => void }): () => void {
		return this.#inner.subscribe(watch);
	}

	async acquireOwnership(claim: {
		logId: string;
		harness: string;
		ownerId: string;
		ttlMs: number;
		affinity?: string;
	}): Promise<{ epoch: number; expired?: boolean } | null> {
		return await this.#run("acquireOwnership", () => this.#inner.acquireOwnership(claim));
	}

	async renewOwnership(claim: {
		logId: string;
		ownerId: string;
		epoch: number;
		ttlMs: number;
	}): Promise<boolean> {
		return await this.#run("renewOwnership", () => this.#inner.renewOwnership(claim));
	}

	async releaseOwnership(claim: {
		logId: string;
		ownerId: string;
		epoch: number;
		wakeInMs?: number;
	}): Promise<void> {
		await this.#run("releaseOwnership", () => this.#inner.releaseOwnership(claim));
	}

	async pinToWorkers(pin: {
		logId: string;
		epoch: number;
		affinity: string | null;
	}): Promise<void> {
		await this.#run("pinToWorkers", () => this.#inner.pinToWorkers(pin));
	}

	async markHostAlive(beat: { hostId: string; ttlMs: number }): Promise<void> {
		await this.#run("markHostAlive", () => this.#inner.markHostAlive(beat));
	}

	async listLogsWithoutOwner(query: {
		limit: number;
		harnesses?: ReadonlyArray<string>;
		affinity?: string;
	}): Promise<Array<OrphanedLog>> {
		return await this.#run("listLogsWithoutOwner", () => this.#inner.listLogsWithoutOwner(query));
	}

	async offerInput(input: {
		logId: string;
		harness: string;
		inputId: string;
		record: LogRecord;
	}): Promise<OfferResult> {
		return await this.#run("offerInput", () => this.#inner.offerInput(input));
	}

	async listOfferedInputs(query: { logId: string }): Promise<Array<OfferedInput>> {
		return await this.#run("listOfferedInputs", () => this.#inner.listOfferedInputs(query));
	}

	async getSnapshot(query: { logId: string }): Promise<LogSnapshot | null> {
		return await this.#run("getSnapshot", () => this.#inner.getSnapshot(query));
	}

	async putSnapshot(snapshot: { logId: string; epoch: number } & LogSnapshot): Promise<void> {
		await this.#run("putSnapshot", () => this.#inner.putSnapshot(snapshot));
	}

	async truncate(cut: { logId: string; epoch: number; beforeSeq: number }): Promise<void> {
		await this.#run("truncate", () => this.#inner.truncate(cut));
	}

	async deleteLog(target: { logId: string }): Promise<void> {
		await this.#run("deleteLog", () => this.#inner.deleteLog(target));
	}

	async #run<T>(operation: string, fn: () => Promise<T>): Promise<T> {
		return await executeWithFaultInjection(operation, fn, {
			fail: this.#fail,
			maxRetries: this.#maxRetries,
		});
	}
}

export class TransientMetadataStore implements MetadataStore {
	readonly #inner: MetadataStore;
	readonly #fail: TransientFailureScheduler | undefined;
	readonly #maxRetries: number;

	constructor(inner: MetadataStore, options: TransientPersistenceOptions = {}) {
		this.#inner = inner;
		this.#fail = options.fail;
		this.#maxRetries = options.maxRetries ?? DEFAULT_MAX_RETRIES;
	}

	async get(namespace: string, key: string): Promise<unknown> {
		return await this.#run("get", () => this.#inner.get(namespace, key));
	}

	async getVersioned(
		namespace: string,
		key: string,
	): Promise<{ value: unknown; revision: string } | null> {
		const getVersioned = this.#inner.getVersioned?.bind(this.#inner);
		if (getVersioned === undefined) return null;
		return await this.#run("getVersioned", () => getVersioned(namespace, key));
	}

	async set(namespace: string, key: string, value: unknown): Promise<void> {
		await this.#run("set", () => this.#inner.set(namespace, key, value));
	}

	async setIf(
		namespace: string,
		key: string,
		value: unknown,
		expectedRevision: string | null,
	): Promise<{ ok: true; revision: string } | { ok: false; reason: "conflict" }> {
		const setIf = this.#inner.setIf?.bind(this.#inner);
		if (setIf === undefined) {
			throw new Error("Inner metadata store does not implement setIf");
		}
		return await this.#run("setIf", () => setIf(namespace, key, value, expectedRevision));
	}

	async delete(namespace: string, key: string): Promise<void> {
		await this.#run("delete", () => this.#inner.delete(namespace, key));
	}

	async #run<T>(operation: string, fn: () => Promise<T>): Promise<T> {
		return await executeWithFaultInjection(operation, fn, {
			fail: this.#fail,
			maxRetries: this.#maxRetries,
		});
	}
}

export class TransientSessionIndexStore implements SessionIndexStore {
	readonly #inner: SessionIndexStore;
	readonly #fail: TransientFailureScheduler | undefined;
	readonly #maxRetries: number;

	constructor(inner: SessionIndexStore, options: TransientPersistenceOptions = {}) {
		this.#inner = inner;
		this.#fail = options.fail;
		this.#maxRetries = options.maxRetries ?? DEFAULT_MAX_RETRIES;
	}

	async get(key: SessionIndexKey): Promise<SessionIndexEntry | undefined> {
		return await this.#run("sessionGet", () => this.#inner.get(key));
	}

	async getVersioned(
		key: SessionIndexKey,
	): Promise<{ entry: SessionIndexEntry; revision: string } | undefined> {
		return await this.#run("sessionGetVersioned", () => this.#inner.getVersioned(key));
	}

	async upsert(entry: SessionIndexEntry): Promise<void> {
		await this.#run("sessionUpsert", () => this.#inner.upsert(entry));
	}

	async upsertIf(input: {
		entry: SessionIndexEntry;
		revision: string | null;
	}): Promise<{ ok: true; revision: string } | { ok: false; reason: "conflict" }> {
		return await this.#run("sessionUpsertIf", () => this.#inner.upsertIf(input));
	}

	async list(options?: SessionIndexListOptions): Promise<SessionIndexPage> {
		return await this.#run("sessionList", () => this.#inner.list(options));
	}

	async delete(key: SessionIndexKey): Promise<void> {
		await this.#run("sessionDelete", () => this.#inner.delete(key));
	}

	async #run<T>(operation: string, fn: () => Promise<T>): Promise<T> {
		return await executeWithFaultInjection(operation, fn, {
			fail: this.#fail,
			maxRetries: this.#maxRetries,
		});
	}
}

/** Fault-injecting wrapper around a {@link TsukaimaPersistenceBundle} (`LogStore`, `MetadataStore`, `SessionIndexStore`). */
export class TransientHarnessPersistence implements TsukaimaPersistenceBundle {
	readonly log: TransientLogStore;
	readonly metadata: TransientMetadataStore;
	readonly persistence: HarnessPersistence;
	readonly sessions: TransientSessionIndexStore;

	constructor(bundle: TsukaimaPersistenceBundle, options: TransientPersistenceOptions = {}) {
		this.log = new TransientLogStore(bundle.log, options);
		this.metadata = new TransientMetadataStore(bundle.metadata, options);
		this.sessions = new TransientSessionIndexStore(bundle.sessions, options);
		this.persistence = defineAIPersistence({
			stores: {
				log: this.log,
				metadata: this.metadata,
				sessions: this.sessions,
			},
		});
	}
}

export { TransientHarnessPersistence as ChaoticPersistence };
