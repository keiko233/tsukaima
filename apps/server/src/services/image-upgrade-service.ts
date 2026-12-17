import { randomUUID } from "node:crypto";
import { and, desc, eq, sql } from "drizzle-orm";
import { clamp } from "es-toolkit";
import type { RestartStatus, UpgradeCheck, UpgradeRecord } from "@tsukaima/contracts";
import { runtimeUpgrades, type TsukaimaDatabase } from "@tsukaima/db";
import type { AuditEntry } from "@tsukaima/sdk";
import type { Logger } from "../logging.ts";
import { compareSemver, isPrerelease, parseSemver } from "./image-upgrade/semver.ts";
import type { UpdaterChannel, UpdaterStatus } from "./image-upgrade/updater-handoff.ts";
import type { UpgradePort } from "./upgrade-port.ts";
import { toRecord, type UpgradeStartOptions, type UpgradeStartResult } from "./upgrade-service.ts";

/** No progress from the updater for this long means it died or was never running. */
const DEFAULT_STALE_AFTER_MS = 20 * 60_000;
const ACTIVE_STATUSES = ["running", "restarting"] as const;
/** The settings page re-checks often; anonymous registry pulls are rate limited. */
const TAG_CACHE_MS = 60_000;

export interface ImageUpgradeServiceOptions {
	readonly audit?: (entry: AuditEntry) => Promise<void> | void;
	/** Commit baked into the image (`TSUKAIMA_COMMIT`); empty when unknown. */
	readonly currentCommit: string;
	readonly currentVersion: () => string;
	readonly database: () => TsukaimaDatabase | undefined;
	readonly listTags: (repository: string) => Promise<readonly string[]>;
	readonly logger: Logger;
	readonly now?: () => number;
	/** Registry repository without a tag, for example `ghcr.io/<owner>/tsukaima`. */
	readonly repository: string;
	readonly staleAfterMs?: number;
	readonly updater: UpdaterChannel;
}

type UpgradeRow = typeof runtimeUpgrades.$inferSelect;

/**
 * Upstream-only upgrades. The running image is the version source of truth, so the service
 * never touches `/app`: it compares the running version with the stable release tags published
 * to the registry and, on request, hands the target version to the external updater.
 *
 * Only a version crosses that boundary. The updater composes the image reference from its own
 * configuration, and the app never holds the Docker socket.
 */
export class ImageUpgradeService implements UpgradePort {
	readonly #audit: ImageUpgradeServiceOptions["audit"];
	readonly #currentCommit: string;
	readonly #currentVersion: () => string;
	readonly #database: ImageUpgradeServiceOptions["database"];
	readonly #listTags: ImageUpgradeServiceOptions["listTags"];
	readonly #logger: Logger;
	readonly #now: () => number;
	readonly #repository: string;
	readonly #staleAfterMs: number;
	readonly #updater: UpdaterChannel;
	#starting = false;
	#tagCache: { readonly at: number; readonly tags: readonly string[] } | undefined;

	constructor(options: ImageUpgradeServiceOptions) {
		this.#audit = options.audit;
		this.#currentCommit = options.currentCommit;
		this.#currentVersion = options.currentVersion;
		this.#database = options.database;
		this.#listTags = options.listTags;
		this.#logger = options.logger.child("tsukaima::server::image-upgrade");
		this.#now = options.now ?? Date.now;
		this.#repository = options.repository.trim();
		this.#staleAfterMs = options.staleAfterMs ?? DEFAULT_STALE_AFTER_MS;
		this.#updater = options.updater;
	}

	#db(): TsukaimaDatabase {
		const database = this.#database();
		if (database === undefined) throw new Error("Domain database is not ready");
		return database;
	}

	check(): Promise<UpgradeCheck> {
		return this.#check(false);
	}

	async #tags(fresh: boolean): Promise<readonly string[]> {
		const cached = this.#tagCache;
		if (!fresh && cached !== undefined && this.#now() - cached.at < TAG_CACHE_MS) {
			return cached.tags;
		}
		const tags = await this.#listTags(this.#repository);
		this.#tagCache = { at: this.#now(), tags };
		return tags;
	}

	async #check(fresh: boolean): Promise<UpgradeCheck> {
		const currentVersion = this.#currentVersion();
		const channel = isPrerelease(currentVersion) ? "prerelease" : "stable";
		const base = {
			ahead: 0,
			behind: 0,
			branch: channel,
			canUpgrade: false,
			currentCommit: this.#currentCommit,
			currentVersion,
			dirty: false,
			mode: "none" as const,
			remote: this.#repository,
			status: "unavailable" as const,
			upstreamCommit: "",
			upstreamRef: "",
			upstreamVersion: "",
		};
		if (this.#repository.length === 0)
			return { ...base, reason: "image_repository_not_configured" };
		if (parseSemver(currentVersion) === undefined) {
			return { ...base, reason: "current_version_invalid" };
		}
		let tags: readonly string[];
		try {
			tags = await this.#tags(fresh);
		} catch (error) {
			this.#logger.warn("image tag lookup failed", {
				error: error instanceof Error ? error.message : String(error),
				repository: this.#repository,
			});
			return { ...base, reason: "registry_unreachable" };
		}
		// Stable installs ignore prereleases; a prerelease install follows prereleases too.
		const releases = tags
			.filter((tag) => parseSemver(tag) !== undefined)
			.filter((tag) => channel === "prerelease" || !isPrerelease(tag))
			.toSorted((left, right) => compareSemver(right, left) ?? 0);
		const latest = releases[0];
		if (latest === undefined) return { ...base, reason: "no_release_tags" };
		const newer = releases.filter((tag) => compareSemver(tag, currentVersion) === 1);
		if (newer.length === 0) {
			return {
				...base,
				status: "up_to_date",
				upstreamRef: `${this.#repository}:${currentVersion}`,
				upstreamVersion: currentVersion,
			};
		}
		const updaterAlive = await this.#updater.isUpdaterAlive();
		return {
			...base,
			behind: newer.length,
			canUpgrade: updaterAlive,
			mode: updaterAlive ? "image" : "none",
			status: "available",
			upstreamRef: `${this.#repository}:${latest}`,
			upstreamVersion: latest,
			...(updaterAlive ? {} : { reason: "image_updater_not_running" }),
		};
	}

	async start(input: UpgradeStartOptions = {}): Promise<UpgradeStartResult> {
		if (this.#starting) throw new Error("upgrade_already_starting");
		this.#starting = true;
		try {
			const database = this.#db();
			const active = await this.#reconcile();
			if (active !== undefined) throw new Error(`upgrade_in_progress:${active.id}`);
			const requestedBy = input.requestedBy ?? "webui-admin";
			const check = await this.#check(true);
			if (check.status === "unavailable") {
				throw new Error(`upgrade_check_failed:${check.reason ?? "unavailable"}`);
			}
			if (check.status === "up_to_date") throw new Error("already_up_to_date");
			if (!check.canUpgrade) throw new Error(check.reason ?? "no_upgrade_mode");
			const now = this.#now();
			const id = randomUUID();
			const [row] = await database
				.insert(runtimeUpgrades)
				.values({
					ahead: 0,
					autoFinalize: true,
					behind: check.behind,
					branch: check.branch,
					completedAtMs: null,
					createdAtMs: now,
					currentCommit: check.currentCommit,
					currentVersion: check.currentVersion,
					error: null,
					id,
					mode: "image",
					remote: check.remote,
					restartId: null,
					status: "running",
					targetCommit: "",
					targetVersion: check.upstreamVersion,
					taskId: null,
					updatedAtMs: now,
					upstreamRef: check.upstreamRef,
					workspaceSessionId: null,
					worktreePath: null,
				})
				.returning();
			if (row === undefined) throw new Error("upgrade_persist_failed");
			try {
				await this.#updater.writeRequest({
					currentVersion: check.currentVersion,
					id,
					requestedAt: new Date(now).toISOString(),
					requestedBy,
					targetVersion: check.upstreamVersion,
				});
			} catch (error) {
				await this.#fail(row.id, `could not hand the request to the updater: ${messageOf(error)}`);
				throw error;
			}
			await this.#auditRecord({
				action: "runtime.upgrade.start",
				actorId: requestedBy,
				actorKind: "user",
				payload: {
					mode: "image",
					remote: row.remote,
					targetVersion: row.targetVersion,
				},
				result: "ok",
				targetId: id,
				targetKind: "runtime-upgrade",
			});
			this.#logger.info("image upgrade handed to updater", {
				targetVersion: row.targetVersion,
				upgradeId: id,
			});
			return { upgrade: toRecord(row), workspace: null };
		} finally {
			this.#starting = false;
		}
	}

	/** Image upgrades have no merge step: the updater applies them without review. */
	async finalize(): Promise<{ restart: RestartStatus; upgrade: UpgradeRecord }> {
		throw new Error("upgrade_not_finalizable:image");
	}

	async status(): Promise<UpgradeRecord | null> {
		await this.#reconcile();
		const rows = await this.#db()
			.select()
			.from(runtimeUpgrades)
			.orderBy(desc(runtimeUpgrades.createdAtMs))
			.limit(1);
		return rows[0] === undefined ? null : toRecord(rows[0]);
	}

	async history(limit = 20): Promise<readonly UpgradeRecord[]> {
		await this.#reconcile();
		const rows = await this.#db()
			.select()
			.from(runtimeUpgrades)
			.orderBy(desc(runtimeUpgrades.createdAtMs))
			.limit(clamp(limit, 1, 100));
		return rows.map(toRecord);
	}

	/**
	 * Runs at boot. A replaced container finds its own version at or above the target and settles
	 * the row `completed`; an updater that rolled back reports so in its status file.
	 */
	async recover(): Promise<void> {
		await this.#reconcile();
	}

	/** Restart intents belong to the git-based service; nothing here is tied to one. */
	async failRestart(): Promise<void> {}

	/**
	 * Settle in-flight image rows from what is observable: the running version and the updater's
	 * status file. Returns the row that is still genuinely in progress, if any.
	 */
	async #reconcile(): Promise<UpgradeRow | undefined> {
		const database = this.#db();
		const rows = await database
			.select()
			.from(runtimeUpgrades)
			.where(
				and(
					eq(runtimeUpgrades.mode, "image"),
					sql`${runtimeUpgrades.status} IN (${sql.join(
						ACTIVE_STATUSES.map((status) => sql`${status}`),
						sql`, `,
					)})`,
				),
			)
			.orderBy(desc(runtimeUpgrades.createdAtMs));
		let stillActive: UpgradeRow | undefined;
		for (const row of rows) {
			const verdict = await this.#verdict(row);
			if (verdict.kind === "active") {
				stillActive ??= verdict.row;
				continue;
			}
			const now = this.#now();
			await database
				.update(runtimeUpgrades)
				.set({
					completedAtMs: now,
					error: verdict.kind === "failed" ? verdict.message : null,
					status: verdict.kind === "failed" ? "failed" : "completed",
					updatedAtMs: now,
				})
				.where(eq(runtimeUpgrades.id, row.id));
			if (verdict.kind === "failed") await this.#updater.clearRequest(row.id);
			this.#logger.info("image upgrade settled", { status: verdict.kind, upgradeId: row.id });
			await this.#auditRecord({
				action: "runtime.upgrade.settle",
				actorKind: "system",
				payload: { mode: "image", targetVersion: row.targetVersion },
				...(verdict.kind === "failed" ? { reason: verdict.message } : {}),
				result: verdict.kind === "failed" ? "failed" : "ok",
				targetId: row.id,
				targetKind: "runtime-upgrade",
			});
		}
		return stillActive;
	}

	async #verdict(
		row: UpgradeRow,
	): Promise<
		| { readonly kind: "active"; readonly row: UpgradeRow }
		| { readonly kind: "completed" }
		| { readonly kind: "failed"; readonly message: string }
	> {
		const running = compareSemver(this.#currentVersion(), row.targetVersion);
		if (running === 0 || running === 1) return { kind: "completed" };
		const status = await this.#updater.readStatus();
		const own: UpdaterStatus | undefined = status?.requestId === row.id ? status : undefined;
		if (own?.state === "failed" || own?.state === "rolled_back") {
			return {
				kind: "failed",
				message: own.message.length > 0 ? own.message : `updater reported ${own.state}`,
			};
		}
		const progressedAt = own === undefined ? 0 : Date.parse(own.updatedAt) || 0;
		const lastSignal = Math.max(row.updatedAtMs, progressedAt);
		if (this.#now() - lastSignal > this.#staleAfterMs) {
			return { kind: "failed", message: "the updater did not apply the update in time" };
		}
		if (own?.state === "restarting" && row.status === "running") {
			const [updated] = await this.#db()
				.update(runtimeUpgrades)
				.set({ status: "restarting", updatedAtMs: Math.max(lastSignal, this.#now()) })
				.where(eq(runtimeUpgrades.id, row.id))
				.returning();
			return { kind: "active", row: updated ?? row };
		}
		return { kind: "active", row };
	}

	async #fail(id: string, message: string): Promise<void> {
		const now = this.#now();
		await this.#db()
			.update(runtimeUpgrades)
			.set({ completedAtMs: now, error: message, status: "failed", updatedAtMs: now })
			.where(eq(runtimeUpgrades.id, id));
	}

	async #auditRecord(entry: AuditEntry): Promise<void> {
		try {
			await this.#audit?.(entry);
		} catch (error) {
			this.#logger.warn("upgrade audit failed", { error: messageOf(error) });
		}
	}
}

function messageOf(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}
