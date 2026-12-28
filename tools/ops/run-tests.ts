#!/usr/bin/env bun
/**
 * Duration-weighted multi-process test runner for Tsukaima.
 *
 * Literature Basis:
 * - R. L. Graham, "Bounds on Multiprocessing Timing Anomalies", SIAM Journal on Applied
 *   Mathematics, 17(2):416-429, 1969 (https://epubs.siam.org/doi/10.1137/0117039):
 *   Longest-Processing-Time-First (LPT) list scheduling orders jobs by non-increasing processing
 *   time and assigns each job to the least-loaded worker, guaranteeing makespan <= (4/3 - 1/(3m)) OPT.
 */
import { spawnSync } from "node:child_process";
import { existsSync, promises as fs } from "node:fs";
import { availableParallelism, tmpdir } from "node:os";
import { join, resolve } from "node:path";

export interface TestJobUnit {
	readonly files: readonly string[];
	readonly id: string;
	readonly weightMs: number;
}

export interface PlannedTestShard {
	readonly estimatedMs: number;
	readonly files: readonly string[];
	readonly index: number;
}

export interface ParsedRunnerCli {
	readonly dryRun: boolean;
	readonly mode: "passthrough" | "sharded";
	readonly passthroughArgs: readonly string[];
	readonly requestedShards?: number | undefined;
}

const STATIC_WEIGHT_PRIORS_MS: Readonly<Record<string, number>> = {
	"apps/server/tests/admin-settings-tools.test.ts": 3_000,
	"apps/server/tests/auth.test.ts": 1_800,
	"apps/server/tests/batch-2-acceptance.test.ts": 4_200,
	"apps/server/tests/batch-4-acceptance.test.ts": 8_500,
	"apps/server/tests/batch-4-scheduling.test.ts": 6_200,
	"apps/server/tests/chat-self-tune-tools.test.ts": 3_600,
	"apps/server/tests/context-provider.test.ts": 6_800,
	"apps/server/tests/memory-service.test.ts": 4_400,
	"apps/server/tests/reply-recovery.test.ts": 4_600,
	"apps/server/tests/sticker-meme.test.ts": 3_800,
	"apps/server/tests/workspace-native-runner.test.ts": 7_500,
	"packages/coding/src/tanstack-workspace-runner.test.ts": 4_000,
	"packages/core/src/index.test.ts": 1_800,
	"packages/core/src/persistence/persistence.test.ts": 3_200,
	"packages/migration/src/phase9.test.ts": 2_400,
	"plugins/mcp/src/mcp.test.ts": 5_000,
	"plugins/onebot-napcat/src/actions.test.ts": 2_200,
	"plugins/proactive-scheduler/src/scheduler.test.ts": 5_500,
	"plugins/sticker-meme/src/sticker-meme.test.ts": 9_500,
};

function normalizePath(path: string): string {
	return path.replaceAll("\\", "/").replace(/^\.\//u, "");
}

export function resolveCoLocationGroup(path: string): string | undefined {
	const normalized = normalizePath(path);
	if (normalized.startsWith("packages/migration/") || normalized.startsWith("tools/migration/")) {
		return "__group:migration-fixtures__";
	}
	if (normalized.startsWith("apps/web/")) {
		return "__group:web-dom__";
	}
	return undefined;
}

export function estimateTestWeightMs(
	path: string,
	overrides?: Readonly<Record<string, number>>,
): number {
	const normalized = normalizePath(path);
	const cached = overrides?.[normalized];
	if (typeof cached === "number" && Number.isFinite(cached) && cached > 0) {
		return Math.max(50, Math.round(cached));
	}
	const prior = STATIC_WEIGHT_PRIORS_MS[normalized];
	if (prior !== undefined) return prior;
	if (normalized.startsWith("apps/server/tests/")) return 1_400;
	if (normalized.startsWith("plugins/")) return 750;
	if (normalized.startsWith("packages/coding/")) return 700;
	if (normalized.startsWith("packages/migration/")) return 650;
	if (normalized.startsWith("packages/core/")) return 450;
	if (normalized.startsWith("apps/web/")) return 80;
	return 250;
}

export function resolveShardCount(options?: {
	readonly cpuCount?: number | undefined;
	readonly envShards?: string | undefined;
	readonly fileCount?: number | undefined;
	readonly requestedShards?: number | undefined;
}): number {
	const maxFiles = Math.max(1, options?.fileCount ?? 64);
	const explicit =
		options?.requestedShards ??
		(options?.envShards !== undefined && options.envShards.trim().length > 0
			? Number.parseInt(options.envShards, 10)
			: undefined);
	if (explicit !== undefined && Number.isFinite(explicit) && explicit >= 1) {
		return Math.min(maxFiles, Math.min(16, explicit));
	}
	const cpus = Math.max(1, options?.cpuCount ?? availableParallelism());
	const target = cpus <= 1 ? 1 : cpus === 2 ? 3 : cpus <= 4 ? 4 : Math.min(8, cpus);
	return Math.min(maxFiles, target);
}

export function parseRunnerCliArgs(argv: readonly string[]): ParsedRunnerCli {
	let requestedShards: number | undefined;
	let dryRun = false;
	const remaining: string[] = [];

	for (let index = 0; index < argv.length; index += 1) {
		const arg = argv[index]!;
		if (arg === "--dry-run") {
			dryRun = true;
			continue;
		}
		if (arg.startsWith("--shards=")) {
			const parsed = Number.parseInt(arg.slice("--shards=".length), 10);
			if (Number.isFinite(parsed) && parsed >= 1) {
				requestedShards = parsed;
				continue;
			}
		}
		if (arg === "--shards" && index + 1 < argv.length) {
			const parsed = Number.parseInt(argv[index + 1]!, 10);
			if (Number.isFinite(parsed) && parsed >= 1) {
				requestedShards = parsed;
				index += 1;
				continue;
			}
		}
		remaining.push(arg);
	}

	if (remaining.length > 0) {
		return { dryRun, mode: "passthrough", passthroughArgs: remaining, requestedShards };
	}
	return { dryRun, mode: "sharded", passthroughArgs: [], requestedShards };
}

export function planLptShards(
	files: readonly string[],
	shardCount: number,
	overrides?: Readonly<Record<string, number>>,
): readonly PlannedTestShard[] {
	const normalized = [...new Set(files.map(normalizePath))].toSorted();
	const coLocatedGroups = new Map<string, string[]>();
	const units: TestJobUnit[] = [];

	for (const file of normalized) {
		const group = resolveCoLocationGroup(file);
		if (group !== undefined) {
			const list = coLocatedGroups.get(group) ?? [];
			list.push(file);
			coLocatedGroups.set(group, list);
			continue;
		}
		units.push({
			files: [file],
			id: file,
			weightMs: estimateTestWeightMs(file, overrides),
		});
	}

	for (const [groupId, groupFiles] of coLocatedGroups.entries()) {
		const groupWeight = groupFiles.reduce(
			(sum, file) => sum + estimateTestWeightMs(file, overrides),
			0,
		);
		units.push({
			files: groupFiles,
			id: groupId,
			weightMs: groupWeight,
		});
	}

	// Graham's LPT rule: sort descending by weight with deterministic lexicographic tie-breaking.
	units.sort((left, right) => right.weightMs - left.weightMs || left.id.localeCompare(right.id));

	const effectiveShards = Math.max(1, Math.min(shardCount, Math.max(1, units.length)));
	const buckets = Array.from({ length: effectiveShards }, (_, index) => ({
		estimatedMs: 0,
		files: [] as string[],
		index,
	}));

	for (const unit of units) {
		let best = buckets[0]!;
		for (let idx = 1; idx < buckets.length; idx += 1) {
			const candidate = buckets[idx]!;
			if (
				candidate.estimatedMs < best.estimatedMs ||
				(candidate.estimatedMs === best.estimatedMs && candidate.files.length < best.files.length)
			) {
				best = candidate;
			}
		}
		best.files.push(...unit.files);
		best.estimatedMs += unit.weightMs;
	}

	return buckets.filter((bucket) => bucket.files.length > 0);
}

const IGNORED_PREFIXES = ["e2e/", "node_modules/", "dist/", ".git/", ".turbo/"] as const;

export async function discoverTestFiles(root: string): Promise<string[]> {
	const glob = new Bun.Glob("**/*.{test,spec}.{ts,tsx}");
	const discovered: string[] = [];
	for await (const entry of glob.scan({ cwd: root, dot: false, onlyFiles: true })) {
		const normalized = normalizePath(entry);
		if (
			IGNORED_PREFIXES.some(
				(prefix) => normalized.startsWith(prefix) || normalized.includes(`/${prefix}`),
			)
		) {
			continue;
		}
		discovered.push(normalized);
	}
	return discovered.toSorted();
}

export function sanitizedChildEnv(
	extra?: Readonly<Record<string, string>>,
): Record<string, string> {
	const env: Record<string, string> = {};
	for (const [key, value] of Object.entries(process.env)) {
		if (key === "BASH_ENV" || value === undefined) continue;
		env[key] = value;
	}
	return { ...env, NODE_ENV: env.NODE_ENV ?? "test", ...extra };
}

export async function ensureGeneratedParaglide(root: string): Promise<void> {
	const webRuntime = join(root, "apps/web/src/paraglide/runtime.js");
	const acpRuntime = join(root, "plugins/acp/src/paraglide/runtime.js");
	if (existsSync(webRuntime) && existsSync(acpRuntime)) return;

	const proc = Bun.spawn(["bun", "apps/web/scripts/compile-plugin-i18n.ts"], {
		cwd: root,
		env: sanitizedChildEnv(),
		stderr: "pipe",
		stdout: "pipe",
	});
	const [exitCode, stderrText] = await Promise.all([proc.exited, new Response(proc.stderr).text()]);
	if (exitCode !== 0) {
		throw new Error(`Paraglide i18n preflight failed (exit ${exitCode}): ${stderrText.trim()}`);
	}
}

function restoreMigrationFixtures(root: string): void {
	spawnSync("git", ["restore", "--source=HEAD", "--", "packages/migration/fixtures"], {
		cwd: root,
		env: sanitizedChildEnv(),
		stdio: "ignore",
	});
}

/**
 * `mock.module` is process-wide and bun orders files by directory scan, so without isolation a mock
 * from one file reaches the next and the suite passes or fails depending on the machine.
 */
const BUN_TEST_COMMAND = ["bun", "test", "--isolate"] as const;

async function runPassthrough(root: string, args: readonly string[]): Promise<number> {
	await ensureGeneratedParaglide(root);
	restoreMigrationFixtures(root);
	try {
		const proc = Bun.spawn([...BUN_TEST_COMMAND, ...args], {
			cwd: root,
			env: sanitizedChildEnv(),
			stderr: "inherit",
			stdin: "inherit",
			stdout: "inherit",
		});
		return await proc.exited;
	} finally {
		restoreMigrationFixtures(root);
	}
}

export async function runShardedSuite(root: string, cli: ParsedRunnerCli): Promise<number> {
	const startedAt = performance.now();
	await ensureGeneratedParaglide(root);
	restoreMigrationFixtures(root);

	const files = await discoverTestFiles(root);
	if (files.length === 0) {
		console.log("[test] No test files discovered.");
		return 0;
	}

	const shardCount = resolveShardCount({
		envShards: process.env.TSUKAIMA_TEST_SHARDS,
		fileCount: files.length,
		requestedShards: cli.requestedShards,
	});
	const shards = planLptShards(files, shardCount);

	if (cli.dryRun) {
		for (const shard of shards) {
			console.log(
				`[test:dry-run] shard ${shard.index + 1}/${shards.length}: ${shard.files.length} files (est ${(shard.estimatedMs / 1_000).toFixed(2)}s)`,
			);
		}
		return 0;
	}

	if (shards.length === 1) {
		return runPassthrough(root, shards[0]!.files);
	}

	console.log(`[test] Running ${files.length} test files across ${shards.length} LPT shards...`);
	const tempDirs: string[] = [];
	const verbose = process.env.TSUKAIMA_TEST_VERBOSE === "1";

	try {
		const outcomes = await Promise.all(
			shards.map(async (shard) => {
				const shardTmp = await fs.mkdtemp(join(tmpdir(), `tsukaima-test-s${shard.index + 1}-`));
				tempDirs.push(shardTmp);
				const shardStart = performance.now();
				const proc = Bun.spawn([...BUN_TEST_COMMAND, ...shard.files], {
					cwd: root,
					env: sanitizedChildEnv({
						BUN_TMPDIR: shardTmp,
						TMPDIR: shardTmp,
					}),
					stderr: "pipe",
					stdout: "pipe",
				});
				const [exitCode, stdoutText, stderrText] = await Promise.all([
					proc.exited,
					new Response(proc.stdout).text(),
					new Response(proc.stderr).text(),
				]);
				const elapsedSec = ((performance.now() - shardStart) / 1_000).toFixed(2);
				const tag = `[test:shard ${shard.index + 1}/${shards.length}]`;
				if (exitCode === 0) {
					console.log(`${tag} PASS ${shard.files.length} files in ${elapsedSec}s`);
					if (verbose) {
						console.log(stdoutText);
						console.error(stderrText);
					}
				} else {
					console.error(
						`${tag} FAIL (exit ${exitCode}) ${shard.files.length} files in ${elapsedSec}s`,
					);
				}
				return { elapsedSec, exitCode, shard, stderrText, stdoutText };
			}),
		);

		const failed = outcomes.filter((outcome) => outcome.exitCode !== 0);
		if (failed.length > 0) {
			for (const failure of failed) {
				console.error(
					`\n=== Failed Shard ${failure.shard.index + 1}/${shards.length} Diagnostics ===`,
				);
				if (failure.stderrText.length > 0) console.error(failure.stderrText);
				if (verbose && failure.stdoutText.length > 0) console.error(failure.stdoutText);
			}
			return failed[0]!.exitCode || 1;
		}

		const wallSec = ((performance.now() - startedAt) / 1_000).toFixed(2);
		console.log(
			`[test] All ${files.length} test files passed across ${shards.length} shards in ${wallSec}s.`,
		);
		return 0;
	} finally {
		restoreMigrationFixtures(root);
		await Promise.all(
			tempDirs.map((directory) => fs.rm(directory, { force: true, recursive: true })),
		);
	}
}

if (import.meta.main) {
	const root = resolve(import.meta.dirname, "../..");
	const cli = parseRunnerCliArgs(process.argv.slice(2));
	process.exitCode =
		cli.mode === "passthrough"
			? await runPassthrough(root, cli.passthroughArgs)
			: await runShardedSuite(root, cli);
}
