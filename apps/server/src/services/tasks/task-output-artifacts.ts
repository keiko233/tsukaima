import { appendFile, mkdir, open, readdir, rm, stat } from "node:fs/promises";
import { join, relative, resolve } from "node:path";
import type { AgentTaskOutputPage } from "@tsukaima/contracts";
import { assertConfinedTargetPath } from "../execution-target-router.ts";

const DEFAULT_RING_MAX_BYTES = 64 * 1024;
const DEFAULT_SPILL_MAX_BYTES = 10 * 1024 * 1024;
const DEFAULT_OUTPUT_PAGE_LIMIT = 8 * 1024;
const MAX_OUTPUT_PAGE_LIMIT = 65_536;

interface ActiveRing {
	chunks: Uint8Array[];
	ringBytes: number;
	totalBytes: number;
	truncated: boolean;
	spillPath: string | undefined;
	spillBytes: number;
	writeChain: Promise<void>;
}

/**
 * Bounded live output ring buffer (64 KiB RAM/task) with confined spill files under
 * `<dataDir>/task-artifacts/<taskId>/output.log` (capped at 10 MiB).
 */
export class TaskOutputArtifacts {
	readonly #artifactsRoot: string;
	readonly #ringMaxBytes: number;
	readonly #spillMaxBytes: number;
	readonly #rings = new Map<string, ActiveRing>();

	constructor(options: {
		readonly dataDir: string;
		readonly ringMaxBytes?: number | undefined;
		readonly spillMaxBytes?: number | undefined;
	}) {
		this.#artifactsRoot = resolve(options.dataDir, "task-artifacts");
		this.#ringMaxBytes = options.ringMaxBytes ?? DEFAULT_RING_MAX_BYTES;
		this.#spillMaxBytes = options.spillMaxBytes ?? DEFAULT_SPILL_MAX_BYTES;
	}

	get artifactsRoot(): string {
		return this.#artifactsRoot;
	}

	append(taskId: string, stream: "stdout" | "stderr" | "log", chunk: string | Uint8Array): void {
		const rawBytes = typeof chunk === "string" ? new TextEncoder().encode(chunk) : chunk;
		if (rawBytes.byteLength === 0) return;
		const prefix = stream === "stderr" ? new TextEncoder().encode("[stderr] ") : undefined;
		const bytes =
			prefix === undefined
				? rawBytes
				: (() => {
						const merged = new Uint8Array(prefix.byteLength + rawBytes.byteLength);
						merged.set(prefix, 0);
						merged.set(rawBytes, prefix.byteLength);
						return merged;
					})();

		let ring = this.#rings.get(taskId);
		if (ring === undefined) {
			ring = {
				chunks: [],
				ringBytes: 0,
				spillBytes: 0,
				spillPath: undefined,
				totalBytes: 0,
				truncated: false,
				writeChain: Promise.resolve(),
			};
			this.#rings.set(taskId, ring);
		}
		ring.totalBytes += bytes.byteLength;
		ring.chunks.push(bytes);
		ring.ringBytes += bytes.byteLength;
		while (ring.ringBytes > this.#ringMaxBytes && ring.chunks.length > 1) {
			const dropped = ring.chunks.shift();
			if (dropped !== undefined) ring.ringBytes -= dropped.byteLength;
		}
		if (ring.ringBytes > this.#ringMaxBytes && ring.chunks.length === 1) {
			const only = ring.chunks[0]!;
			ring.chunks[0] = only.subarray(only.byteLength - this.#ringMaxBytes);
			ring.ringBytes = ring.chunks[0].byteLength;
		}

		if (ring.spillBytes < this.#spillMaxBytes) {
			const remaining = this.#spillMaxBytes - ring.spillBytes;
			const toWrite = bytes.byteLength <= remaining ? bytes : bytes.subarray(0, remaining);
			if (bytes.byteLength > remaining) ring.truncated = true;
			ring.spillBytes += toWrite.byteLength;
			const currentRing = ring;
			currentRing.writeChain = currentRing.writeChain
				.then(async () => {
					const dir = join(this.#artifactsRoot, taskId);
					const file = join(dir, "output.log");
					await mkdir(dir, { mode: 0o700, recursive: true });
					await appendFile(file, toWrite, { mode: 0o600 });
					currentRing.spillPath = relative(this.#artifactsRoot, file);
				})
				.catch(() => undefined);
		} else {
			ring.truncated = true;
		}
	}

	async finalize(taskId: string): Promise<string | null> {
		const ring = this.#rings.get(taskId);
		if (ring === undefined) return null;
		await ring.writeChain.catch(() => undefined);
		const spillPath = ring.spillPath ?? null;
		this.#rings.delete(taskId);
		return spillPath;
	}

	async persistTextArtifact(taskId: string, content: string): Promise<string> {
		const dir = join(this.#artifactsRoot, taskId);
		const file = join(dir, "output.log");
		await mkdir(dir, { mode: 0o700, recursive: true });
		const encoded = new TextEncoder().encode(content);
		const bounded =
			encoded.byteLength > this.#spillMaxBytes ? encoded.subarray(0, this.#spillMaxBytes) : encoded;
		await appendFile(file, bounded, { mode: 0o600 });
		return relative(this.#artifactsRoot, file);
	}

	async readOutputPage(input: {
		readonly taskId: string;
		readonly artifactPath: string | null;
		readonly offset?: number | undefined;
		readonly limit?: number | undefined;
	}): Promise<AgentTaskOutputPage> {
		const offset = Math.max(0, Math.trunc(input.offset ?? 0));
		const limit = Math.max(
			1,
			Math.min(MAX_OUTPUT_PAGE_LIMIT, Math.trunc(input.limit ?? DEFAULT_OUTPUT_PAGE_LIMIT)),
		);
		const active = this.#rings.get(input.taskId);
		if (active !== undefined) {
			await active.writeChain.catch(() => undefined);
		}
		const relPath = active?.spillPath ?? input.artifactPath;
		if (relPath !== null && relPath !== undefined && relPath.length > 0) {
			await mkdir(this.#artifactsRoot, { mode: 0o700, recursive: true });
			const candidate = join(this.#artifactsRoot, relPath);
			const confined = await assertConfinedTargetPath(candidate, [this.#artifactsRoot], {
				baseCwd: this.#artifactsRoot,
			});
			const info = await stat(confined).catch(() => undefined);
			if (info !== undefined && info.isFile()) {
				const totalBytes = info.size;
				if (offset >= totalBytes) {
					return {
						content: "",
						hasMore: false,
						limit,
						nextOffset: null,
						offset,
						taskId: input.taskId,
						totalBytes,
						truncated: active?.truncated === true,
					};
				}
				const toRead = Math.min(limit, totalBytes - offset);
				const buf = Buffer.alloc(toRead);
				const handle = await open(confined, "r");
				try {
					const { bytesRead } = await handle.read(buf, 0, toRead, offset);
					const nextOffset = offset + bytesRead;
					const hasMore = nextOffset < totalBytes;
					return {
						content: buf.subarray(0, bytesRead).toString("utf8"),
						hasMore,
						limit,
						nextOffset: hasMore ? nextOffset : null,
						offset,
						taskId: input.taskId,
						totalBytes,
						truncated: active?.truncated === true,
					};
				} finally {
					await handle.close();
				}
			}
		}
		if (active !== undefined) {
			const merged = Buffer.concat(active.chunks);
			const totalBytes = merged.byteLength;
			const slice = merged.subarray(
				Math.min(offset, totalBytes),
				Math.min(offset + limit, totalBytes),
			);
			const nextOffset = offset + slice.byteLength;
			const hasMore = nextOffset < totalBytes;
			return {
				content: slice.toString("utf8"),
				hasMore,
				limit,
				nextOffset: hasMore ? nextOffset : null,
				offset,
				taskId: input.taskId,
				totalBytes,
				truncated: active.truncated,
			};
		}
		return {
			content: "",
			hasMore: false,
			limit,
			nextOffset: null,
			offset,
			taskId: input.taskId,
			totalBytes: 0,
			truncated: false,
		};
	}

	async removeTaskArtifacts(taskIds: readonly string[]): Promise<void> {
		for (const taskId of taskIds) {
			this.#rings.delete(taskId);
			const dir = join(this.#artifactsRoot, taskId);
			await rm(dir, { force: true, recursive: true }).catch(() => undefined);
		}
	}

	async pruneOrphanedArtifactDirs(knownTaskIds: ReadonlySet<string>): Promise<void> {
		const entries = await readdir(this.#artifactsRoot).catch(() => []);
		for (const entry of entries) {
			if (!entry.startsWith("tsk_") || knownTaskIds.has(entry) || this.#rings.has(entry)) continue;
			await rm(join(this.#artifactsRoot, entry), { force: true, recursive: true }).catch(
				() => undefined,
			);
		}
	}
}
