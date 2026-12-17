import { afterEach, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { migrateDomainDatabase, openDomainDatabase } from "@tsukaima/db";
import { ImageUpgradeService } from "../src/services/image-upgrade-service.ts";
import {
	listRegistryTags,
	parseImageRepository,
} from "../src/services/image-upgrade/registry-tags.ts";
import { compareSemver, isPrerelease } from "../src/services/image-upgrade/semver.ts";
import {
	UPDATER_HEARTBEAT_FILE,
	UPDATER_REQUEST_FILE,
	UPDATER_STATUS_FILE,
	UpdaterHandoff,
} from "../src/services/image-upgrade/updater-handoff.ts";

const directories: string[] = [];

afterEach(async () => {
	await Promise.all(
		directories.splice(0).map((directory) => rm(directory, { force: true, recursive: true })),
	);
});

const logger = { child: () => logger, info() {}, warn() {}, error() {}, debug() {} };

async function harness(
	options: {
		readonly tags?: readonly string[] | Error;
		readonly version?: string;
		readonly updaterAlive?: boolean;
	} = {},
) {
	const root = await mkdtemp(join(tmpdir(), "tsukaima-image-upgrade-"));
	directories.push(root);
	const database = await openDomainDatabase(join(root, "domain.sqlite"));
	migrateDomainDatabase(database);
	const updaterDir = join(root, "updater");
	let clock = Date.parse("2030-01-01T00:00:00Z");
	let version = options.version ?? "1.0.0";
	let tags: readonly string[] | Error = options.tags ?? ["1.0.0", "1.1.0", "latest"];
	let lookups = 0;
	const audits: Array<{ action: string; result: string }> = [];
	const handoff = new UpdaterHandoff(updaterDir, { now: () => clock });
	const service = new ImageUpgradeService({
		audit: (entry) => {
			audits.push({ action: entry.action, result: entry.result });
		},
		currentCommit: "abc123",
		currentVersion: () => version,
		database: () => database,
		listTags: async () => {
			lookups += 1;
			if (tags instanceof Error) throw tags;
			return tags;
		},
		logger: logger as never,
		now: () => clock,
		repository: "ghcr.io/example/tsukaima",
		staleAfterMs: 10 * 60_000,
		updater: handoff,
	});
	const heartbeat = async () => {
		const path = join(updaterDir, UPDATER_HEARTBEAT_FILE);
		await Bun.write(path, "ok");
		const seconds = clock / 1000;
		await utimes(path, seconds, seconds);
	};
	if (options.updaterAlive !== false) await heartbeat();
	return {
		advance: (ms: number) => {
			clock += ms;
		},
		audits,
		database,
		heartbeat,
		lookups: () => lookups,
		service,
		setTags: (next: readonly string[] | Error) => {
			tags = next;
		},
		setVersion: (next: string) => {
			version = next;
		},
		updaterDir,
	};
}

describe("semver", () => {
	test("orders releases and prereleases", () => {
		expect(compareSemver("1.2.0", "1.10.0")).toBe(-1);
		expect(compareSemver("1.0.0", "1.0.0-rc.1")).toBe(1);
		expect(compareSemver("1.0.0-rc.2", "1.0.0-rc.10")).toBe(-1);
		expect(compareSemver("latest", "1.0.0")).toBeUndefined();
		expect(isPrerelease("1.0.0-rc.1")).toBe(true);
		expect(isPrerelease("1.0.0")).toBe(false);
	});
});

describe("registry tag listing", () => {
	test("parses registry hosts and Docker Hub shorthand", () => {
		expect(parseImageRepository("ghcr.io/example/tsukaima:1.0.0")).toEqual({
			host: "ghcr.io",
			name: "example/tsukaima",
		});
		expect(parseImageRepository("example/tsukaima")).toEqual({
			host: "registry-1.docker.io",
			name: "example/tsukaima",
		});
		expect(parseImageRepository("")).toBeUndefined();
		expect(parseImageRepository("ghcr.io/Bad Name")).toBeUndefined();
	});

	test("follows the anonymous bearer challenge and pagination", async () => {
		const seen: string[] = [];
		const fetchImpl = (async (input: URL | string, init?: RequestInit) => {
			const url = new URL(String(input));
			seen.push(`${url.origin}${url.pathname}${url.search}`);
			const authorization = new Headers(init?.headers).get("authorization");
			if (url.pathname === "/token") {
				expect(url.searchParams.get("scope")).toBe("repository:example/tsukaima:pull");
				return Response.json({ token: "t0k" });
			}
			if (authorization !== "Bearer t0k") {
				return new Response("", {
					headers: {
						"www-authenticate":
							'Bearer realm="https://ghcr.test/token",service="ghcr.test",scope="repository:example/tsukaima:pull"',
					},
					status: 401,
				});
			}
			if (url.searchParams.get("last") === null) {
				return Response.json(
					{ tags: ["1.0.0"] },
					{ headers: { link: '</v2/example/tsukaima/tags/list?last=1.0.0&n=1000>; rel="next"' } },
				);
			}
			return Response.json({ tags: ["1.1.0", "latest"] });
		}) as unknown as typeof fetch;
		const tags = await listRegistryTags("ghcr.test/example/tsukaima", { fetch: fetchImpl });
		expect(tags).toEqual(["1.0.0", "1.1.0", "latest"]);
		expect(seen.some((entry) => entry.includes("last=1.0.0"))).toBe(true);
	});

	test("refuses a plaintext token realm on a remote registry", async () => {
		const fetchImpl = (async () =>
			new Response("", {
				headers: { "www-authenticate": 'Bearer realm="http://evil.test/token"' },
				status: 401,
			})) as unknown as typeof fetch;
		await expect(
			listRegistryTags("ghcr.test/example/tsukaima", { fetch: fetchImpl }),
		).rejects.toThrow("registry_token_realm_insecure");
	});
});

describe("ImageUpgradeService", () => {
	test("reports the newest stable release and ignores prereleases and non-release tags", async () => {
		const h = await harness({
			tags: ["1.0.0", "1.2.0", "1.3.0-rc.1", "latest", "edge", "buildcache-amd64"],
		});
		const check = await h.service.check();
		expect(check).toMatchObject({
			behind: 1,
			canUpgrade: true,
			currentVersion: "1.0.0",
			mode: "image",
			status: "available",
			upstreamRef: "ghcr.io/example/tsukaima:1.2.0",
			upstreamVersion: "1.2.0",
		});
	});

	test("a prerelease install follows prereleases", async () => {
		const h = await harness({ tags: ["1.0.0-rc.1", "1.0.0-rc.2"], version: "1.0.0-rc.1" });
		expect((await h.service.check()).upstreamVersion).toBe("1.0.0-rc.2");
	});

	test("is up to date and never offers a downgrade", async () => {
		const h = await harness({ version: "2.0.0" });
		const check = await h.service.check();
		expect(check).toMatchObject({ canUpgrade: false, mode: "none", status: "up_to_date" });
	});

	test("reports unavailable when the registry cannot be reached", async () => {
		const h = await harness({ tags: new Error("offline") });
		expect(await h.service.check()).toMatchObject({
			canUpgrade: false,
			reason: "registry_unreachable",
			status: "unavailable",
		});
	});

	test("caches tag lookups for the check but not for start", async () => {
		const h = await harness();
		await h.service.check();
		await h.service.check();
		expect(h.lookups()).toBe(1);
		await h.service.start();
		expect(h.lookups()).toBe(2);
	});

	test("offers the update but refuses to start without a running updater (policy denial)", async () => {
		const h = await harness({ updaterAlive: false });
		expect(await h.service.check()).toMatchObject({
			canUpgrade: false,
			reason: "image_updater_not_running",
			status: "available",
		});
		await expect(h.service.start()).rejects.toThrow("image_updater_not_running");
		expect(await h.service.status()).toBeNull();
	});

	test("an updater whose heartbeat went stale is not running", async () => {
		const h = await harness();
		h.advance(5 * 60_000);
		expect((await h.service.check()).reason).toBe("image_updater_not_running");
	});

	test("start hands a version, never an image reference, to the updater", async () => {
		const h = await harness();
		const { upgrade, workspace } = await h.service.start({ requestedBy: "admin-1" });
		expect(workspace).toBeNull();
		expect(upgrade).toMatchObject({ mode: "image", status: "running", targetVersion: "1.1.0" });
		const request = JSON.parse(await readFile(join(h.updaterDir, UPDATER_REQUEST_FILE), "utf8"));
		expect(request).toEqual({
			currentVersion: "1.0.0",
			id: upgrade.id,
			requestedAt: "2030-01-01T00:00:00.000Z",
			requestedBy: "admin-1",
			targetVersion: "1.1.0",
		});
		expect(h.audits[0]).toEqual({ action: "runtime.upgrade.start", result: "ok" });
	});

	test("rejects a second start while one is in flight, then allows it after it settles", async () => {
		const h = await harness();
		const first = await h.service.start();
		await expect(h.service.start()).rejects.toThrow(`upgrade_in_progress:${first.upgrade.id}`);
		await writeFile(
			join(h.updaterDir, UPDATER_STATUS_FILE),
			JSON.stringify({
				message: "health check failed",
				requestId: first.upgrade.id,
				state: "rolled_back",
				updatedAt: new Date().toISOString(),
			}),
		);
		const settled = await h.service.status();
		expect(settled).toMatchObject({ error: "health check failed", status: "failed" });
		await h.heartbeat();
		await expect(h.service.start()).resolves.toMatchObject({ upgrade: { status: "running" } });
	});

	test("is idempotent when there is nothing to upgrade to", async () => {
		const h = await harness({ version: "1.1.0" });
		await expect(h.service.start()).rejects.toThrow("already_up_to_date");
		await expect(h.service.start()).rejects.toThrow("already_up_to_date");
	});

	test("tracks updater progress and settles completed after the container is replaced (restart recovery)", async () => {
		const h = await harness();
		const { upgrade } = await h.service.start();
		await writeFile(
			join(h.updaterDir, UPDATER_STATUS_FILE),
			JSON.stringify({
				message: "",
				requestId: upgrade.id,
				state: "restarting",
				updatedAt: new Date().toISOString(),
			}),
		);
		expect((await h.service.status())?.status).toBe("restarting");
		// The new container boots at the target version and recovers the row.
		h.setVersion("1.1.0");
		await h.service.recover();
		const history = await h.service.history();
		expect(history[0]).toMatchObject({ error: null, status: "completed" });
		expect(history[0]?.completedAt).not.toBeNull();
	});

	test("fails an upgrade the updater never acknowledged", async () => {
		const h = await harness();
		const { upgrade } = await h.service.start();
		h.advance(11 * 60_000);
		const settled = await h.service.status();
		expect(settled).toMatchObject({
			error: "the updater did not apply the update in time",
			id: upgrade.id,
			status: "failed",
		});
		// The unconsumed request is withdrawn so a late updater cannot apply a stale intent.
		await expect(readFile(join(h.updaterDir, UPDATER_REQUEST_FILE), "utf8")).rejects.toThrow();
	});

	test("ignores a status file that belongs to a different request", async () => {
		const h = await harness();
		const { upgrade } = await h.service.start();
		await writeFile(
			join(h.updaterDir, UPDATER_STATUS_FILE),
			JSON.stringify({
				message: "old failure",
				requestId: "someone-else",
				state: "failed",
				updatedAt: new Date().toISOString(),
			}),
		);
		expect(await h.service.status()).toMatchObject({ id: upgrade.id, status: "running" });
	});

	test("has no merge step", async () => {
		const h = await harness();
		await expect(h.service.finalize()).rejects.toThrow("upgrade_not_finalizable:image");
	});
});
