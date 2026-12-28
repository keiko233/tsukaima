import { describe, expect, test } from "bun:test";
import { markdownToPlainText } from "./markdown-plain";

describe("markdownToPlainText (P-TK-22)", () => {
	test("strips headings and blockquotes", () => {
		expect(markdownToPlainText("# Summary\n\n### Details\n> quoted note")).toBe(
			"Summary Details quoted note",
		);
	});

	test("strips bold, italic, and strikethrough while preserving snake_case identifiers", () => {
		expect(
			markdownToPlainText(
				"Status: **failed**, *retrying*, ~~old~~ in `goal_step_runner` and foo_bar_baz",
			),
		).toBe("Status: failed, retrying, old in goal_step_runner and foo_bar_baz");
		expect(markdownToPlainText("__strong__ and _em_")).toBe("strong and em");
	});

	test("unwraps links and images to readable labels and drops reference definitions", () => {
		expect(
			markdownToPlainText(
				"See [the report](https://example.com/r) and ![chart](https://example.com/c.png)\n[ref]: https://example.com",
			),
		).toBe("See the report and chart");
		expect(markdownToPlainText("Read [docs][1] now.\n[1]: https://example.com/docs")).toBe(
			"Read docs now.",
		);
	});

	test("strips unordered, ordered, and task list markers", () => {
		expect(
			markdownToPlainText("- first\n* second\n+ third\n- [x] done\n1. step one\n2) step two"),
		).toBe("first second third done step one step two");
	});

	test("unwraps inline code and fenced code blocks", () => {
		expect(markdownToPlainText("Run `bun test`:\n```ts\nconst ok = true;\n```\nDone.")).toBe(
			"Run bun test: const ok = true; Done.",
		);
	});

	test("flattens Markdown tables without pipes or separator rows", () => {
		const md = [
			"| Step | Result |",
			"| --- | :---: |",
			"| **Login** | `ok` |",
			"| Sync | failed |",
		].join("\n");
		expect(markdownToPlainText(md)).toBe("Step Result Login ok Sync failed");
	});

	test("returns empty string for empty or separator-only input", () => {
		expect(markdownToPlainText("   \n---\n   ")).toBe("");
	});
});
