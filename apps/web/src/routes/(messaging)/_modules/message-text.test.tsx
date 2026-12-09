import { describe, expect, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import { MessageText } from "./message-text";

describe("MessageText", () => {
	test("renders plain text without parsing Markdown when markdown is false", () => {
		const html = renderToStaticMarkup(<MessageText text="## Heading\n\n**bold** and `code`" />);
		expect(html).toContain("whitespace-pre-wrap");
		expect(html).not.toContain("<h2>");
		expect(html).not.toContain("<strong>");
		expect(html).toContain("## Heading");
	});

	test("renders headings, CJK emphasis, code blocks, tables, task lists, and autolinks", () => {
		const source = [
			"[Workspace subagent finished]",
			"workspaceSessionId: sess-demo",
			"taskId: task-demo",
			"summary:",
			"## 报告",
			"",
			"**任务 id:** task-demo",
			"",
			"**1) `demo status`** — 已完成",
			"```json",
			'{"status": "ok"}',
			"```",
			"",
			"- [x] Done",
			"- [ ] Pending",
			"",
			"| Key | Value |",
			"| --- | --- |",
			"| A | 1 |",
			"",
			"Reference: https://example.invalid/docs",
		].join("\n");

		const html = renderToStaticMarkup(<MessageText markdown text={source} />);
		expect(html).toContain("<h2>报告</h2>");
		expect(html).toContain("<strong>任务 id:</strong>");
		expect(html).toContain("<strong>1) <code>demo status</code></strong>");
		expect(html).toContain('<code class="language-json">');
		expect(html).toContain('type="checkbox"');
		expect(html).toContain("<table>");
		expect(html).toContain(
			'<a href="https://example.invalid/docs" rel="noopener noreferrer" target="_blank">https://example.invalid/docs</a>',
		);
	});

	test("escapes raw HTML and does not load external images", () => {
		const html = renderToStaticMarkup(
			<MessageText
				markdown
				text={"<script>alert(1)</script>\n\n![diagram](https://example.invalid/pic.png)"}
			/>,
		);
		expect(html).not.toContain("<script>");
		expect(html).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
		expect(html).toContain("<span>diagram</span>");
		expect(html).not.toContain("https://example.invalid/pic.png");
	});

	test("handles incomplete trailing syntax cleanly in streaming mode", () => {
		const html = renderToStaticMarkup(
			<MessageText markdown streaming text={"## In progress\n\n```ts\nconst x = 1;"} />,
		);
		expect(html).toContain("<h2>In progress</h2>");
		expect(html).toContain('<code class="language-ts">');
		expect(html).toContain("const x = 1;");
	});
});
