import { afterEach, describe, expect, test } from "bun:test";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
	computeMonotonicUpdate,
	formatBaseline,
	isDriftScopedFile,
	scanFileDrift,
	scanUiDrift,
} from "./ui-drift.ts";

const directories: string[] = [];

afterEach(async () => {
	await Promise.all(
		directories.splice(0).map((dir) => fs.rm(dir, { force: true, recursive: true })),
	);
});

async function tempDir(): Promise<string> {
	const dir = await fs.mkdtemp(join(tmpdir(), "tsukaima-ui-drift-"));
	directories.push(dir);
	return dir;
}

async function writeFile(root: string, relativePath: string, content: string): Promise<void> {
	const full = join(root, relativePath);
	await fs.mkdir(dirname(full), { recursive: true });
	await fs.writeFile(full, content, "utf8");
}

describe("ui-drift scanner (F-DR-*)", () => {
	test("scopes files per F-DR-00", () => {
		expect(isDriftScopedFile("apps/web/src/routes/login.tsx")).toBe(true);
		expect(isDriftScopedFile("packages/ui/src/components/button.tsx")).toBe(true);
		expect(isDriftScopedFile("packages/sdk/src/ui/components.tsx")).toBe(true);
		expect(isDriftScopedFile("plugins/acp/src/ui.tsx")).toBe(true);
		expect(isDriftScopedFile("plugins/acp/src/ui-sidebar.tsx")).toBe(true);
		expect(isDriftScopedFile("apps/web/src/lib/theme.test.ts")).toBe(false);
		expect(isDriftScopedFile("apps/web/src/route-tree.gen.ts")).toBe(false);
		expect(isDriftScopedFile("apps/web/src/paraglide/messages.js")).toBe(false);
		expect(isDriftScopedFile("plugins/acp/src/index.ts")).toBe(false);
	});

	test("detects palette classes, literal colours, off-scale type, and old tokens", () => {
		const counts = scanFileDrift(
			"apps/web/src/example.tsx",
			[
				'export const a = "bg-emerald-500 text-white";',
				'export const b = "#ff00aa rgba(0, 0, 0, 0.5)";',
				'export const c = "text-[11px] font-bold text-2xl";',
				'export const d = "bg-accent bg-accent-soft border-accent-line bg-border/60 glass";',
			].join("\n"),
		);
		expect(counts["F-DR-01"]).toBe(2);
		expect(counts["F-DR-02"]).toBe(2);
		expect(counts["F-DR-03"]).toBe(3);
		expect(counts["F-DR-04"]).toBe(3);
	});

	test("exempts text-2xl on login and schedule detail routes", () => {
		const login = scanFileDrift("apps/web/src/routes/login.tsx", 'const c = "text-2xl";');
		const schedule = scanFileDrift(
			"apps/web/src/routes/(tasks)/tasks/$scheduleId.tsx",
			'const c = "text-2xl";',
		);
		expect(login["F-DR-03"]).toBeUndefined();
		expect(schedule["F-DR-03"]).toBeUndefined();
	});

	test("detects raw controls, roles, shape, browser dialogs, and decorative effects", () => {
		const src = [
			'export const x = <button type="button" role="dialog">hi</button>;',
			'export const hidden = <input type="file" className="sr-only" />;',
			'export const y = "rounded shadow-md rounded-[4px]";',
			'export const z = () => window.confirm("sure?");',
			'export const w = "backdrop-blur-sm animate-shimmer";',
		].join("\n");
		const web = scanFileDrift("apps/web/src/example.tsx", src);
		expect(web["F-DR-05"]).toBe(1);
		expect(web["F-DR-06"]).toBe(1);
		expect(web["F-DR-07"]).toBe(3);
		expect(web["F-DR-08"]).toBe(1);
		expect(web["F-DR-09"]).toBe(2);

		const uiPkg = scanFileDrift("packages/ui/src/components/example.tsx", src);
		expect(uiPkg["F-DR-05"]).toBeUndefined();
		expect(uiPkg["F-DR-06"]).toBeUndefined();
	});

	test("honours preceding-line ui-drift-allow comments and ignores prose comments", () => {
		const src = [
			"// A pen resting on the glass is contact",
			"// ui-drift-allow F-DR-01: video viewport frame",
			'export const ok = "bg-black";',
			'export const bad = "bg-black";',
		].join("\n");
		const counts = scanFileDrift("apps/web/src/viewer.tsx", src);
		expect(counts["F-DR-01"]).toBe(1);
		expect(counts["F-DR-04"]).toBeUndefined();
	});

	test("enforces monotonic ratchet and refuses increases in --update", async () => {
		const root = await tempDir();
		await writeFile(root, "apps/web/src/a.tsx", 'export const a = "bg-black";\n');
		await writeFile(root, "apps/web/src/b.tsx", 'export const b = "bg-card";\n');

		const result = await scanUiDrift({
			root,
			files: ["apps/web/src/a.tsx", "apps/web/src/b.tsx"],
			baseline: {
				"apps/web/src/a.tsx": { "F-DR-01": 1 },
				"apps/web/src/b.tsx": { "F-DR-01": 1 },
			},
		});
		expect(result.violations).toEqual([
			{
				path: "apps/web/src/b.tsx",
				rule: "F-DR-01",
				actual: 0,
				baseline: 1,
				reason: "stale-baseline-rule",
			},
		]);

		const refused = computeMonotonicUpdate(
			{ "apps/web/src/a.tsx": { "F-DR-01": 1 } },
			{ "apps/web/src/a.tsx": { "F-DR-01": 2 } },
		);
		expect(refused.increases).toHaveLength(1);

		const lowered = computeMonotonicUpdate(
			{ "apps/web/src/a.tsx": { "F-DR-01": 2 }, "apps/web/src/b.tsx": { "F-DR-01": 1 } },
			{ "apps/web/src/a.tsx": { "F-DR-01": 1 } },
		);
		expect(lowered.increases).toHaveLength(0);
		expect(formatBaseline(lowered.next)).toBe('{\n\t"apps/web/src/a.tsx": {"F-DR-01": 1}\n}\n');
	});

	test("current repository passes ui-drift baseline check", async () => {
		const repoRoot = join(import.meta.dir, "..", "..");
		const result = await scanUiDrift({ root: repoRoot });
		expect(result.violations).toEqual([]);
	});
});
