import { afterEach, describe, expect, test } from "bun:test";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { classifyFileBudget, countLines, scanFileBudgets } from "./file-budget.ts";

const directories: string[] = [];

afterEach(async () => {
	await Promise.all(
		directories.splice(0).map((directory) => fs.rm(directory, { force: true, recursive: true })),
	);
});

async function temporaryDirectory(): Promise<string> {
	const directory = await fs.mkdtemp(join(tmpdir(), "tsukaima-file-budget-"));
	directories.push(directory);
	return directory;
}

async function writeLines(root: string, relativePath: string, lineCount: number): Promise<void> {
	const target = join(root, relativePath);
	await fs.mkdir(dirname(target), { recursive: true });
	const body = Array.from({ length: lineCount }, (_, idx) => `export const v${idx} = ${idx};`).join(
		"\n",
	);
	await fs.writeFile(target, `${body}\n`, "utf8");
}

describe("file budget scanner", () => {
	test("counts lines consistently with trailing newlines", () => {
		expect(countLines("")).toBe(0);
		expect(countLines("const a = 1;")).toBe(1);
		expect(countLines("const a = 1;\n")).toBe(1);
		expect(countLines("const a = 1;\nconst b = 2;\n")).toBe(2);
		expect(countLines("const a = 1;\r\nconst b = 2;\r\n")).toBe(2);
	});

	test("classifies repository archetypes accurately", () => {
		expect(classifyFileBudget("apps/server/src/lifecycle.ts").archetype).toBe("composition-root");
		expect(classifyFileBudget("apps/server/src/rpc/admin.ts").archetype).toBe("rpc-handler");
		expect(classifyFileBudget("plugins/sticker-meme/src/rpc.ts").archetype).toBe("rpc-handler");
		expect(classifyFileBudget("plugins/sticker-meme/src/ui.tsx").archetype).toBe("ui-component");
		expect(classifyFileBudget("packages/contracts/src/api.ts").archetype).toBe(
			"contract-or-schema",
		);
		expect(classifyFileBudget("packages/db/src/schema.ts").archetype).toBe("contract-or-schema");
		expect(classifyFileBudget("apps/server/src/lifecycle/boot-storage.ts").archetype).toBe(
			"domain-module",
		);
		expect(classifyFileBudget("apps/server/tests/lifecycle.test.ts").archetype).toBe("test");
	});

	test("enforces hard limits, soft warnings, and monotonic legacy ratchets", async () => {
		const root = await temporaryDirectory();
		await writeLines(root, "apps/server/src/lifecycle.ts", 420);
		await writeLines(root, "apps/server/src/services/focused.ts", 550);
		await writeLines(root, "apps/server/src/services/legacy-growing.ts", 801);
		await writeLines(root, "apps/server/src/services/legacy-shrunk.ts", 480);
		await writeLines(root, "plugins/demo/src/gifenc.d.ts", 1200);

		const result = await scanFileBudgets({
			root,
			files: [
				"apps/server/src/lifecycle.ts",
				"apps/server/src/services/focused.ts",
				"apps/server/src/services/legacy-growing.ts",
				"apps/server/src/services/legacy-shrunk.ts",
				"plugins/demo/src/gifenc.d.ts",
			],
			legacyCeilings: {
				"apps/server/src/services/legacy-growing.ts": 800,
				"apps/server/src/services/legacy-shrunk.ts": 950,
			},
		});

		expect(result.filesScanned).toBe(4);
		expect(result.warnings).toEqual([
			{
				path: "apps/server/src/services/focused.ts",
				archetype: "domain-module",
				lines: 550,
				warnLines: 500,
				maxLines: 700,
			},
		]);
		expect(result.violations).toEqual([
			{
				path: "apps/server/src/lifecycle.ts",
				archetype: "composition-root",
				lines: 420,
				limit: 400,
				reason: "exceeds-budget",
			},
			{
				path: "apps/server/src/services/legacy-growing.ts",
				archetype: "domain-module",
				lines: 801,
				limit: 800,
				reason: "exceeds-legacy-ceiling",
			},
			{
				path: "apps/server/src/services/legacy-shrunk.ts",
				archetype: "domain-module",
				lines: 480,
				limit: 700,
				reason: "stale-legacy-ceiling",
			},
		]);
	});

	test("current repository passes all file budget checks", async () => {
		const repoRoot = join(import.meta.dir, "..", "..");
		const result = await scanFileBudgets({ root: repoRoot });
		expect(result.violations).toEqual([]);
		expect(result.filesScanned).toBeGreaterThan(700);
	});
});
