import { describe, expect, test } from "bun:test";
import {
	buildStaticGateSpecs,
	buildTypecheckSpecs,
	parseCheckCliArgs,
	resolveStage2Concurrency,
	TYPECHECK_PROJECTS,
} from "./run-check.ts";

describe("run-check two-stage pipeline orchestrator", () => {
	test("parses --typecheck-only and --dry-run CLI flags", () => {
		expect(parseCheckCliArgs([])).toEqual({ dryRun: false, mode: "full" });
		expect(parseCheckCliArgs(["--typecheck-only"])).toEqual({
			dryRun: false,
			mode: "typecheck-only",
		});
		expect(parseCheckCliArgs(["--dry-run"])).toEqual({ dryRun: true, mode: "full" });
	});

	test("orders typecheck projects Longest-Processing-Time-First and builds all static gates", () => {
		expect(TYPECHECK_PROJECTS.map((project) => project.id)).toEqual([
			"tsc:root",
			"tsc:web",
			"tsc:ui",
			"tsc:sdk",
		]);
		const staticGates = buildStaticGateSpecs("/repo");
		expect(staticGates.map((gate) => gate.id)).toEqual([
			"check:version",
			"check:budget",
			"check:ui-drift",
			"lint",
			"format:check",
		]);
		const tscSpecs = buildTypecheckSpecs("/repo");
		expect(tscSpecs).toHaveLength(4);
		expect(tscSpecs[0]!.cmd).toEqual([
			"/repo/node_modules/.bin/tsc",
			"--noEmit",
			"-p",
			"/repo/tsconfig.json",
		]);
	});

	test("allocates bounded Stage 2 worker concurrency across CPU tiers", () => {
		expect(resolveStage2Concurrency(1)).toEqual({ testShards: 1, tscConcurrency: 1 });
		expect(resolveStage2Concurrency(2)).toEqual({ testShards: 3, tscConcurrency: 2 });
		expect(resolveStage2Concurrency(4)).toEqual({ testShards: 4, tscConcurrency: 3 });
		expect(resolveStage2Concurrency(8)).toEqual({ testShards: 8, tscConcurrency: 4 });
	});
});
