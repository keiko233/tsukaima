import { describe, expect, test } from "bun:test";
import {
	buildSplitDiffRows,
	fileLanguageFromPath,
	hashContentChecksum,
	looksLikeUnifiedDiff,
	parseUnifiedDiff,
	splitFilePath,
} from "./workspace-diff";

describe("workspace-diff", () => {
	const sampleDiff = [
		"diff --git a/src/form.tsx b/src/form.tsx",
		"index 1111111..2222222 100644",
		"--- a/src/form.tsx",
		"+++ b/src/form.tsx",
		"@@ -41,4 +41,5 @@",
		" interface FieldProps {",
		"-  value: string;",
		"+  value: string | undefined;",
		"+  rule?: ValidationRule;",
		" }",
	].join("\n");

	test("detects unified diffs and ignores plain output", () => {
		expect(looksLikeUnifiedDiff(sampleDiff)).toBe(true);
		expect(looksLikeUnifiedDiff("@@ -1,2 +1,3 @@\n-old\n+new")).toBe(true);
		expect(looksLikeUnifiedDiff("ok: 14 tests passed")).toBe(false);
		expect(looksLikeUnifiedDiff("")).toBe(false);
	});

	test("parses line numbers, stats, and file path", () => {
		const parsed = parseUnifiedDiff(sampleDiff);
		expect(parsed.filePath).toBe("src/form.tsx");
		expect(parsed.stats).toEqual({ additions: 2, deletions: 1 });
		const delLine = parsed.lines.find((line) => line.kind === "del");
		expect(delLine?.oldLine).toBe(42);
		expect(delLine?.newLine).toBeNull();
		expect(delLine?.text).toBe("  value: string;");
		const addLines = parsed.lines.filter((line) => line.kind === "add");
		expect(addLines.map((line) => line.newLine)).toEqual([42, 43]);
	});

	test("pairs deletion and addition blocks in split view", () => {
		const parsed = parseUnifiedDiff(sampleDiff);
		const rows = buildSplitDiffRows(parsed.lines);
		const pairs = rows.filter((row) => row.kind === "pair");
		expect(pairs[0]?.left?.text).toBe("interface FieldProps {");
		expect(pairs[0]?.right?.text).toBe("interface FieldProps {");
		expect(pairs[1]?.left?.text).toBe("  value: string;");
		expect(pairs[1]?.right?.text).toBe("  value: string | undefined;");
		expect(pairs[2]?.left).toBeNull();
		expect(pairs[2]?.right?.text).toBe("  rule?: ValidationRule;");
	});

	test("handles file path helpers and content checksums", () => {
		expect(splitFilePath("apps/web/src/app.css")).toEqual({
			dir: "apps/web/src",
			name: "app.css",
		});
		expect(splitFilePath("README.md")).toEqual({ dir: "", name: "README.md" });
		expect(fileLanguageFromPath("src/index.tsx")).toBe("tsx");
		expect(fileLanguageFromPath("Makefile")).toBe("text");
		expect(hashContentChecksum("abc")).not.toBe(hashContentChecksum("abd"));
		expect(hashContentChecksum("abc")).toBe(hashContentChecksum("abc"));
	});
});
