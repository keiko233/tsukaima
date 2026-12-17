import { mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { z } from "zod";

/**
 * File protocol between the app container and the external updater (the compose `updater`
 * sidecar or `ops/image/update.sh`). The app never holds the Docker socket: it only drops a
 * request into `<data>/updater/` and reads the verdict back.
 *
 * The request carries a *version*, never an image reference. The updater composes the image
 * from its own configured repository, so a compromised app container cannot make the updater
 * run an arbitrary image.
 */
export const UPDATER_REQUEST_FILE = "request.json";
export const UPDATER_STATUS_FILE = "status.json";
export const UPDATER_HEARTBEAT_FILE = "heartbeat";

export interface UpdaterRequest {
	readonly currentVersion: string;
	readonly id: string;
	readonly requestedAt: string;
	readonly requestedBy: string;
	readonly targetVersion: string;
}

export const updaterStatusSchema = z.object({
	message: z.string().default(""),
	requestId: z.string(),
	state: z.enum([
		"queued",
		"backing_up",
		"pulling",
		"restarting",
		"completed",
		"failed",
		"rolled_back",
	]),
	updatedAt: z.string(),
});
export type UpdaterStatus = z.infer<typeof updaterStatusSchema>;

/** The updater polls every few seconds; a heartbeat older than this means it is not running. */
const HEARTBEAT_TTL_MS = 90_000;

export interface UpdaterChannel {
	clearRequest(requestId: string): Promise<void>;
	isUpdaterAlive(): Promise<boolean>;
	readStatus(): Promise<UpdaterStatus | undefined>;
	writeRequest(request: UpdaterRequest): Promise<void>;
}

export class UpdaterHandoff implements UpdaterChannel {
	readonly #dir: string;
	readonly #now: () => number;

	constructor(dir: string, options: { readonly now?: () => number } = {}) {
		this.#dir = dir;
		this.#now = options.now ?? Date.now;
	}

	async isUpdaterAlive(): Promise<boolean> {
		try {
			const info = await stat(join(this.#dir, UPDATER_HEARTBEAT_FILE));
			return this.#now() - info.mtimeMs <= HEARTBEAT_TTL_MS;
		} catch {
			return false;
		}
	}

	async writeRequest(request: UpdaterRequest): Promise<void> {
		await mkdir(this.#dir, { recursive: true });
		// Atomic: the updater must never observe a half-written request.
		const temporary = join(this.#dir, `.${UPDATER_REQUEST_FILE}.${request.id}.tmp`);
		await writeFile(temporary, `${JSON.stringify(request, null, "\t")}\n`, { mode: 0o644 });
		await rename(temporary, join(this.#dir, UPDATER_REQUEST_FILE));
	}

	async readStatus(): Promise<UpdaterStatus | undefined> {
		try {
			const parsed = updaterStatusSchema.safeParse(
				JSON.parse(await readFile(join(this.#dir, UPDATER_STATUS_FILE), "utf8")),
			);
			return parsed.success ? parsed.data : undefined;
		} catch {
			return undefined;
		}
	}

	/** Withdraws a request the updater has not consumed yet. Only removes the matching id. */
	async clearRequest(requestId: string): Promise<void> {
		const path = join(this.#dir, UPDATER_REQUEST_FILE);
		try {
			const current = JSON.parse(await readFile(path, "utf8")) as { id?: unknown };
			if (current.id === requestId) await rm(path, { force: true });
		} catch {
			// Already consumed or never written.
		}
	}
}
