#!/usr/bin/env bun
/**
 * Two-stage parallel & overlapped verification orchestrator for `bun run check` and `bun run typecheck`.
 *
 * Stage 1 (Fail-Fast Static Gates + Generated Module Preflight):
 * - Runs `check:version`, `check:budget`, `oxlint`, `oxfmt --check`, and missing Paraglide /
 *   TanStack Router codegen concurrently (~0.9s), aborting immediately on any static violation.
 *
 * Stage 2 (Overlapped LPT Incremental Typecheck + LPT Sharded Test Suite):
 * - Schedules the 4 independent `tsc --noEmit` projects in Longest-Processing-Time-First (LPT)
 *   order (`root`, `web`, `ui`, `sdk`) with bounded worker concurrency while overlapping the
 *   sharded test suite (`tools/ops/run-tests.ts`).
 */
import { existsSync } from "node:fs";
import { availableParallelism } from "node:os";
import { join, resolve } from "node:path";
import {
	ensureGeneratedParaglide,
	parseRunnerCliArgs,
	resolveShardCount,
	runShardedSuite,
	sanitizedChildEnv,
} from "./run-tests.ts";

export interface CheckTaskSpec {
	readonly cmd: readonly string[];
	readonly cwd?: string | undefined;
	readonly id: string;
}

export interface ParsedCheckCli {
	readonly dryRun: boolean;
	readonly mode: "full" | "typecheck-only";
}

export const FORMAT_CHECK_GLOBS: readonly string[] = [
	"apps/**/*.ts",
	"packages/**/*.ts",
	"plugins/**/*.ts",
	"plugins/**/*.json",
	"tools/**/*.ts",
	"tools/**/*.json",
	"e2e/**/*.ts",
	"playwright.config.ts",
	"*.json",
	"*.ts",
	".env.example",
];

/** Ordered Longest-Processing-Time-First (LPT): `root` (~40s cold) -> `web` (~24s) -> `ui` -> `sdk`. */
export const TYPECHECK_PROJECTS: readonly {
	readonly configPath: string;
	readonly id: string;
}[] = [
	{ configPath: "tsconfig.json", id: "tsc:root" },
	{ configPath: "apps/web/tsconfig.json", id: "tsc:web" },
	{ configPath: "packages/ui/tsconfig.json", id: "tsc:ui" },
	{ configPath: "packages/sdk/tsconfig.json", id: "tsc:sdk" },
];

export function parseCheckCliArgs(argv: readonly string[]): ParsedCheckCli {
	let dryRun = false;
	let mode: "full" | "typecheck-only" = "full";
	for (const arg of argv) {
		if (arg === "--dry-run") {
			dryRun = true;
		} else if (arg === "--typecheck-only") {
			mode = "typecheck-only";
		}
	}
	return { dryRun, mode };
}

export function resolveStage2Concurrency(cpuCount = availableParallelism()): {
	readonly testShards: number;
	readonly tscConcurrency: number;
} {
	const cpus = Math.max(1, cpuCount);
	if (cpus <= 1) {
		return { testShards: 1, tscConcurrency: 1 };
	}
	return {
		testShards: resolveShardCount({ cpuCount: cpus }),
		tscConcurrency: cpus <= 2 ? 2 : Math.min(4, Math.max(2, Math.floor(cpus / 2) + 1)),
	};
}

export function buildStaticGateSpecs(root: string): readonly CheckTaskSpec[] {
	const oxlintBin = join(root, "node_modules/.bin/oxlint");
	const oxfmtBin = join(root, "node_modules/.bin/oxfmt");
	return [
		{ cmd: ["bun", "tools/ops/version.ts", "check"], id: "check:version" },
		{ cmd: ["bun", "tools/ops/file-budget.ts"], id: "check:budget" },
		{ cmd: ["bun", "tools/ops/ui-drift.ts"], id: "check:ui-drift" },
		{ cmd: [oxlintBin, "."], id: "lint" },
		{ cmd: [oxfmtBin, "--check", ...FORMAT_CHECK_GLOBS], id: "format:check" },
	];
}

export function buildTypecheckSpecs(root: string): readonly CheckTaskSpec[] {
	const tscBin = join(root, "node_modules/.bin/tsc");
	return TYPECHECK_PROJECTS.map((project) => ({
		cmd: [tscBin, "--noEmit", "-p", join(root, project.configPath)],
		cwd: root,
		id: project.id,
	}));
}

export async function ensureGeneratedRouteTree(root: string): Promise<void> {
	const target = join(root, "apps/web/src/route-tree.gen.ts");
	if (existsSync(target)) return;

	const webDir = join(root, "apps/web");
	const script = [
		"import { tanstackRouterGenerator } from '@tanstack/router-plugin/vite';",
		"const plugin = tanstackRouterGenerator({ target: 'react', autoCodeSplitting: true, generatedRouteTree: 'src/route-tree.gen.ts', routeFileIgnorePattern: '_modules' });",
		"await plugin.configResolved({ root: process.cwd(), command: 'build', plugins: [] });",
	].join(" ");
	const proc = Bun.spawn(["bun", "-e", script], {
		cwd: webDir,
		env: sanitizedChildEnv(),
		stderr: "pipe",
		stdout: "pipe",
	});
	const [exitCode, stderrText] = await Promise.all([proc.exited, new Response(proc.stderr).text()]);
	if (exitCode !== 0) {
		throw new Error(`Route-tree preflight failed (exit ${exitCode}): ${stderrText.trim()}`);
	}
}

interface TaskExecutionResult {
	readonly elapsedMs: number;
	readonly exitCode: number;
	readonly id: string;
	readonly stderrText: string;
	readonly stdoutText: string;
}

async function executeTask(root: string, spec: CheckTaskSpec): Promise<TaskExecutionResult> {
	const startedAt = performance.now();
	const proc = Bun.spawn([...spec.cmd], {
		cwd: spec.cwd ?? root,
		env: sanitizedChildEnv(),
		stderr: "pipe",
		stdout: "pipe",
	});
	const [exitCode, stdoutText, stderrText] = await Promise.all([
		proc.exited,
		new Response(proc.stdout).text(),
		new Response(proc.stderr).text(),
	]);
	return {
		elapsedMs: performance.now() - startedAt,
		exitCode,
		id: spec.id,
		stderrText,
		stdoutText,
	};
}

async function runBoundedPool(
	root: string,
	specs: readonly CheckTaskSpec[],
	concurrency: number,
): Promise<readonly TaskExecutionResult[]> {
	const results: (TaskExecutionResult | undefined)[] = Array.from({ length: specs.length });
	let cursor = 0;
	let failed = false;

	const workers = Array.from({ length: Math.min(concurrency, specs.length) }, async () => {
		while (!failed) {
			const index = cursor;
			cursor += 1;
			if (index >= specs.length) return;
			const outcome = await executeTask(root, specs[index]!);
			results[index] = outcome;
			const sec = (outcome.elapsedMs / 1_000).toFixed(2);
			if (outcome.exitCode === 0) {
				console.log(`[check:${outcome.id}] PASS in ${sec}s`);
			} else {
				failed = true;
				console.error(`[check:${outcome.id}] FAIL (exit ${outcome.exitCode}) in ${sec}s`);
			}
		}
	});

	await Promise.all(workers);
	return results.filter((item): item is TaskExecutionResult => item !== undefined);
}

function reportFailures(results: readonly TaskExecutionResult[]): number {
	const failures = results.filter((item) => item.exitCode !== 0);
	for (const failure of failures) {
		console.error(`\n=== Failed Gate: ${failure.id} ===`);
		if (failure.stdoutText.trim().length > 0) console.error(failure.stdoutText.trimEnd());
		if (failure.stderrText.trim().length > 0) console.error(failure.stderrText.trimEnd());
	}
	return failures[0]?.exitCode || 1;
}

export async function runTypecheckOnly(root: string): Promise<number> {
	const startedAt = performance.now();
	await Promise.all([ensureGeneratedParaglide(root), ensureGeneratedRouteTree(root)]);
	const specs = buildTypecheckSpecs(root);
	const concurrency = Math.min(specs.length, Math.max(2, availableParallelism()));
	const results = await runBoundedPool(root, specs, concurrency);
	if (results.some((item) => item.exitCode !== 0)) {
		return reportFailures(results);
	}
	console.log(
		`[typecheck] All ${specs.length} TypeScript projects passed in ${((performance.now() - startedAt) / 1_000).toFixed(2)}s.`,
	);
	return 0;
}

export async function runFullCheck(root: string, dryRun = false): Promise<number> {
	const staticSpecs = buildStaticGateSpecs(root);
	const tscSpecs = buildTypecheckSpecs(root);
	const { testShards, tscConcurrency } = resolveStage2Concurrency();

	if (dryRun) {
		console.log(
			`[check:dry-run] Stage 1 parallel gates: ${staticSpecs.map((spec) => spec.id).join(", ")}`,
		);
		console.log(
			`[check:dry-run] Stage 2 overlapped: typecheck (${tscSpecs.map((spec) => spec.id).join(", ")}, concurrency=${tscConcurrency}) || test (shards=${testShards})`,
		);
		return 0;
	}

	const totalStart = performance.now();
	const stage1Start = performance.now();
	const [staticResults] = await Promise.all([
		runBoundedPool(root, staticSpecs, staticSpecs.length),
		ensureGeneratedParaglide(root),
		ensureGeneratedRouteTree(root),
	]);
	if (staticResults.some((item) => item.exitCode !== 0)) {
		return reportFailures(staticResults);
	}
	console.log(
		`[check] Stage 1 static gates passed in ${((performance.now() - stage1Start) / 1_000).toFixed(2)}s.`,
	);

	const effectiveShards = process.env.TSUKAIMA_TEST_SHARDS !== undefined ? undefined : testShards;
	const testCli = parseRunnerCliArgs(
		effectiveShards === undefined ? [] : [`--shards=${effectiveShards}`],
	);

	const [tscResults, testExitCode] = await Promise.all([
		runBoundedPool(root, tscSpecs, tscConcurrency),
		runShardedSuite(root, testCli),
	]);

	if (tscResults.some((item) => item.exitCode !== 0)) {
		return reportFailures(tscResults);
	}
	if (testExitCode !== 0) {
		return testExitCode;
	}

	console.log(
		`[check] Full check pipeline passed in ${((performance.now() - totalStart) / 1_000).toFixed(2)}s.`,
	);
	return 0;
}

if (import.meta.main) {
	const root = resolve(import.meta.dirname, "../..");
	const cli = parseCheckCliArgs(process.argv.slice(2));
	process.exitCode =
		cli.mode === "typecheck-only"
			? await runTypecheckOnly(root)
			: await runFullCheck(root, cli.dryRun);
}
