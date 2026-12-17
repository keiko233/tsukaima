import { promises as fs } from "node:fs";
import { join } from "node:path";
import { SKILL_STALE_AFTER_MS, type SkillUsage } from "@tsukaima/contracts";
import type { PluginLogger } from "@tsukaima/sdk";
import { isPlainObject } from "es-toolkit";

const USAGE_FILENAME = ".tsukaima-skill-usage.json";
const MAX_TRACKED_SKILLS = 500;

interface StoredUsageEntry {
	authoredBy?: "user" | "agent" | undefined;
	lastPatchedAtMs?: number | undefined;
	lastUsedAtMs?: number | undefined;
	loadCount: number;
	patchCount: number;
}

export interface SkillUsageStoreOptions {
	readonly logger?: PluginLogger | undefined;
	readonly now?: (() => number) | undefined;
	readonly rootDir?: string | undefined;
}

function nonNegativeInt(value: unknown): number | undefined {
	if (typeof value !== "number" || !Number.isFinite(value) || value < 0) return undefined;
	return Math.floor(value);
}

/**
 * Lightweight usage & provenance store for Agent Skills. Persists as a hidden dotfile inside the
 * primary skill root (ignored by skill directory discovery) and degrades gracefully to in-memory
 * tracking if the root is missing or read-only.
 */
export class SkillUsageStore {
	readonly #entries = new Map<string, StoredUsageEntry>();
	readonly #logger: PluginLogger | undefined;
	readonly #now: () => number;
	#rootDir: string | undefined;
	#loadedRoot: string | undefined;

	constructor(options: SkillUsageStoreOptions = {}) {
		this.#logger = options.logger;
		this.#now = options.now ?? (() => Date.now());
		this.#rootDir = options.rootDir;
	}

	setRootDir(rootDir: string | undefined): void {
		if (this.#rootDir === rootDir) return;
		this.#rootDir = rootDir;
		this.#loadedRoot = undefined;
	}

	async load(): Promise<void> {
		if (this.#rootDir === undefined || this.#loadedRoot === this.#rootDir) return;
		this.#loadedRoot = this.#rootDir;
		const filePath = join(this.#rootDir, USAGE_FILENAME);
		try {
			const raw = await fs.readFile(filePath, "utf8");
			const parsed: unknown = JSON.parse(raw);
			if (!isPlainObject(parsed)) return;
			this.#entries.clear();
			let count = 0;
			for (const [name, value] of Object.entries(parsed)) {
				if (count >= MAX_TRACKED_SKILLS) break;
				if (!isPlainObject(value)) continue;
				const authoredBy =
					value.authoredBy === "agent" || value.authoredBy === "user"
						? value.authoredBy
						: undefined;
				const loadCount = nonNegativeInt(value.loadCount) ?? 0;
				const patchCount = nonNegativeInt(value.patchCount) ?? 0;
				const lastUsedAtMs = nonNegativeInt(value.lastUsedAtMs);
				const lastPatchedAtMs = nonNegativeInt(value.lastPatchedAtMs);
				this.#entries.set(name, {
					...(authoredBy === undefined ? {} : { authoredBy }),
					...(lastPatchedAtMs === undefined ? {} : { lastPatchedAtMs }),
					...(lastUsedAtMs === undefined ? {} : { lastUsedAtMs }),
					loadCount,
					patchCount,
				});
				count += 1;
			}
		} catch {
			// Missing or unreadable telemetry file is never fatal.
		}
	}

	usageFor(name: string): SkillUsage | undefined {
		const entry = this.#entries.get(name);
		if (entry === undefined) return undefined;
		const now = this.#now();
		const lastActivity = entry.lastUsedAtMs ?? entry.lastPatchedAtMs;
		const effectiveStaleMs = entry.loadCount >= 3 ? SKILL_STALE_AFTER_MS * 2 : SKILL_STALE_AFTER_MS;
		const stale =
			lastActivity !== undefined &&
			now - lastActivity > effectiveStaleMs &&
			(entry.authoredBy === "agent" || entry.loadCount > 0);
		return {
			...(entry.authoredBy === undefined ? {} : { authoredBy: entry.authoredBy }),
			...(entry.lastPatchedAtMs === undefined ? {} : { lastPatchedAtMs: entry.lastPatchedAtMs }),
			...(entry.lastUsedAtMs === undefined ? {} : { lastUsedAtMs: entry.lastUsedAtMs }),
			loadCount: entry.loadCount,
			patchCount: entry.patchCount,
			stale,
		};
	}

	async recordLoad(name: string): Promise<void> {
		const entry = this.#ensure(name);
		entry.loadCount += 1;
		entry.lastUsedAtMs = this.#now();
		await this.#persist();
	}

	async recordInstall(name: string, authoredBy: "user" | "agent" = "agent"): Promise<void> {
		const entry = this.#ensure(name);
		entry.authoredBy = authoredBy;
		entry.lastPatchedAtMs = this.#now();
		await this.#persist();
	}

	async recordPatch(name: string): Promise<void> {
		const entry = this.#ensure(name);
		entry.patchCount += 1;
		entry.lastPatchedAtMs = this.#now();
		await this.#persist();
	}

	async recordRemove(name: string): Promise<void> {
		if (!this.#entries.delete(name)) return;
		await this.#persist();
	}

	#ensure(name: string): StoredUsageEntry {
		let entry = this.#entries.get(name);
		if (entry === undefined) {
			entry = { loadCount: 0, patchCount: 0 };
			this.#entries.set(name, entry);
		}
		return entry;
	}

	async #persist(): Promise<void> {
		if (this.#rootDir === undefined) return;
		const target = join(this.#rootDir, USAGE_FILENAME);
		const temp = `${target}.${process.pid}.${Date.now()}.tmp`;
		const serialized: Record<string, StoredUsageEntry> = {};
		for (const [name, entry] of this.#entries.entries()) {
			serialized[name] = entry;
		}
		try {
			await fs.mkdir(this.#rootDir, { recursive: true });
			await fs.writeFile(temp, `${JSON.stringify(serialized, null, 2)}\n`, "utf8");
			await fs.rename(temp, target);
		} catch (error) {
			await fs.rm(temp, { force: true }).catch(() => undefined);
			this.#logger?.debug("skill usage persistence skipped", {
				error: error instanceof Error ? error.message : String(error),
			});
		}
	}
}
