import { describe, expect, test } from "bun:test";
import {
	estimateTestWeightMs,
	parseRunnerCliArgs,
	planLptShards,
	resolveShardCount,
	sanitizedChildEnv,
} from "./run-tests.ts";

describe("LPT multi-process test sharding planner", () => {
	test("balances heavy suites across shards and co-locates migration & web DOM groups", () => {
		const files = [
			"plugins/sticker-meme/src/sticker-meme.test.ts",
			"apps/server/tests/batch-4-acceptance.test.ts",
			"apps/server/tests/workspace-native-runner.test.ts",
			"apps/server/tests/context-provider.test.ts",
			"packages/migration/src/index.test.ts",
			"packages/migration/src/phase9.test.ts",
			"tools/migration/src/remote-baseline.test.ts",
			"apps/web/src/plugins/plugin-panels.test.tsx",
			"apps/web/src/routes/(system)/_modules/memories-page.test.tsx",
			"packages/core/src/small-a.test.ts",
			"packages/core/src/small-b.test.ts",
		];

		const shards = planLptShards(files, 3);
		expect(shards).toHaveLength(3);

		const scheduled = shards.flatMap((shard) => shard.files).toSorted();
		expect(scheduled).toEqual([...files].toSorted());

		const migrationShards = shards.filter((shard) =>
			shard.files.some(
				(file) => file.startsWith("packages/migration/") || file.startsWith("tools/migration/"),
			),
		);
		expect(migrationShards).toHaveLength(1);

		const webShards = shards.filter((shard) =>
			shard.files.some((file) => file.startsWith("apps/web/")),
		);
		expect(webShards).toHaveLength(1);
		expect(webShards[0]!.files).toEqual(
			expect.arrayContaining([
				"apps/web/src/plugins/plugin-panels.test.tsx",
				"apps/web/src/routes/(system)/_modules/memories-page.test.tsx",
			]),
		);

		const stickerShard = shards.find((shard) =>
			shard.files.includes("plugins/sticker-meme/src/sticker-meme.test.ts"),
		);
		const batch4Shard = shards.find((shard) =>
			shard.files.includes("apps/server/tests/batch-4-acceptance.test.ts"),
		);
		expect(stickerShard?.index).not.toBe(batch4Shard?.index);
	});

	test("parses --shards/--dry-run flags and preserves single-file or filter passthrough", () => {
		expect(parseRunnerCliArgs([])).toEqual({
			dryRun: false,
			mode: "sharded",
			passthroughArgs: [],
			requestedShards: undefined,
		});
		expect(parseRunnerCliArgs(["--shards=4", "--dry-run"])).toEqual({
			dryRun: true,
			mode: "sharded",
			passthroughArgs: [],
			requestedShards: 4,
		});
		expect(parseRunnerCliArgs(["apps/server/tests/auth.test.ts", "-t", "bootstraps"])).toEqual({
			dryRun: false,
			mode: "passthrough",
			passthroughArgs: ["apps/server/tests/auth.test.ts", "-t", "bootstraps"],
			requestedShards: undefined,
		});
	});

	test("computes bounded shard counts and strips BASH_ENV from child environments", () => {
		expect(resolveShardCount({ cpuCount: 1, fileCount: 300 })).toBe(1);
		expect(resolveShardCount({ cpuCount: 2, fileCount: 300 })).toBe(3);
		expect(resolveShardCount({ cpuCount: 4, fileCount: 300 })).toBe(4);
		expect(resolveShardCount({ cpuCount: 8, envShards: "6", fileCount: 300 })).toBe(6);
		expect(resolveShardCount({ cpuCount: 8, fileCount: 2, requestedShards: 8 })).toBe(2);
		expect(estimateTestWeightMs("foo.test.ts", { "foo.test.ts": 1234.4 })).toBe(1234);

		const prevBashEnv = process.env.BASH_ENV;
		process.env.BASH_ENV = "/tmp/nonexistent-bashrc";
		try {
			const env = sanitizedChildEnv({ TMPDIR: "/tmp/shard-1" });
			expect(env.BASH_ENV).toBeUndefined();
			expect(env.TMPDIR).toBe("/tmp/shard-1");
		} finally {
			if (prevBashEnv === undefined) {
				delete process.env.BASH_ENV;
			} else {
				process.env.BASH_ENV = prevBashEnv;
			}
		}
	});
});
