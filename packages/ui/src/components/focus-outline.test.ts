import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";

const REPO_ROOT = resolve(import.meta.dir, "../../../..");
const SCAN_ROOTS = ["packages/ui/src", "apps/web/src", "plugins"];
const BAD_OUTLINE_RE =
	/\boutline-none\b[^"'`\n]*\bfocus-visible:outline-\d|\bfocus-visible:outline-\d[^"'`\n]*\boutline-none\b/u;

function collectSourceFiles(dir: string, out: string[] = []): string[] {
	for (const entry of readdirSync(dir)) {
		if (entry === "node_modules" || entry === "dist" || entry === "paraglide") continue;
		const full = join(dir, entry);
		const st = statSync(full);
		if (st.isDirectory()) {
			collectSourceFiles(full, out);
		} else if (
			(entry.endsWith(".ts") || entry.endsWith(".tsx")) &&
			!entry.includes(".test.") &&
			!entry.includes(".spec.") &&
			!entry.endsWith(".gen.ts") &&
			!entry.endsWith(".d.ts")
		) {
			out.push(full);
		}
	}
	return out;
}

describe("focus outline regression guard (M1)", () => {
	test("no component combines outline-none with focus-visible:outline-<width>", () => {
		const hits: string[] = [];
		for (const root of SCAN_ROOTS) {
			const files = collectSourceFiles(resolve(REPO_ROOT, root));
			for (const file of files) {
				if (root === "plugins" && !file.includes("/src/")) continue;
				const content = readFileSync(file, "utf8");
				const lines = content.split("\n");
				lines.forEach((line, index) => {
					if (BAD_OUTLINE_RE.test(line)) {
						hits.push(`${file.slice(REPO_ROOT.length + 1)}:${index + 1}`);
					}
				});
			}
		}
		expect(hits).toEqual([]);
	});
});
