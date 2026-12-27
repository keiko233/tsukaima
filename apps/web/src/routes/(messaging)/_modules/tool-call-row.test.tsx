import { describe, expect, mock, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";

mock.module("@/paraglide/messages", () => ({
	m: {
		tool_call_input: () => "Input",
		tool_call_no_output: () => "No output",
		tool_call_output: () => "Output",
		tool_call_show_all: ({ lines }: { lines: number }) => `Show all (${lines} lines)`,
		tool_call_show_less: () => "Show less",
	},
}));

const { ToolCallRow, toolCallSummary } = await import("./tool-call-row");

const render = (props: Parameters<typeof ToolCallRow>[0]) =>
	renderToStaticMarkup(<ToolCallRow {...props} />);

const FORBIDDEN = ["overflow-auto", "overflow-y-auto", "max-h-80", "max-h-64"];

function expectNoEmbeddedScrolling(html: string) {
	for (const token of FORBIDDEN) expect(html).not.toContain(token);
}

describe("ToolCallRow", () => {
	test("keeps the full arguments and output in the expandable card", () => {
		const payload = "long ".repeat(200);
		const html = render({
			argumentsText: `{"content":"${payload}"}`,
			output: "Memory saved: abc",
			state: "complete",
			toolName: "memory_save",
		});
		expect(html).toContain("memory_save");
		// SSR escapes quotes; the payload itself must survive untruncated.
		expect(html).toContain(payload);
		expect(html).toContain("Memory saved: abc");
		expect(html).toContain('aria-expanded="false"');
		expectNoEmbeddedScrolling(html);
	});

	test("pretty-prints compact JSON arguments in the card", () => {
		const html = render({ argumentsText: '{"a":1,"b":[1,2]}', toolName: "t" });
		// SSR escapes quotes; the indented key/value shows the JSON was formatted.
		expect(html).toContain("&quot;a&quot;: 1");
		expect(html).toContain("&quot;b&quot;: [");
	});

	test("passes non-JSON arguments through unchanged", () => {
		const html = render({ argumentsText: "plain words", toolName: "t" });
		expect(html).toContain("plain words");
	});

	test("surfaces the most telling argument in the collapsed row", () => {
		expect(toolCallSummary('{"path":"src/app.ts","other":1}')).toBe("src/app.ts");
		expect(toolCallSummary('{"file_path":"/tmp/x","a":1}')).toBe("/tmp/x");
		expect(toolCallSummary('{"query":"needle"}')).toBe("needle");
		expect(toolCallSummary('{"command":"bun test"}')).toBe("bun test");
		expect(toolCallSummary('{"url":"https://example.invalid"}')).toBe("https://example.invalid");
		expect(toolCallSummary('{"pattern":"TODO"}')).toBe("TODO");
		expect(toolCallSummary('{"sessionId":"s1"}')).toBe("s1");
		expect(toolCallSummary('{"name":"widget"}')).toBe("widget");
		expect(toolCallSummary('{"a":1,"b":2}')).toBe('{"a":1,"b":2}');
		expect(toolCallSummary("plain text")).toBe("plain text");
		expect(toolCallSummary(undefined)).toBe("");
	});

	test("renders the smart summary in the header", () => {
		const html = render({ argumentsText: '{"path":"README.md"}', toolName: "read" });
		expect(html).toContain("README.md");
	});

	test("does not duplicate the full output outside the collapsed card", () => {
		const html = render({ output: "hit", state: "complete", toolName: "web_search" });
		expect(html.match(/>hit</g)).toHaveLength(1);
		expect(html).toContain('aria-hidden="true"');
	});

	test("is not expandable when there is nothing to show", () => {
		const html = render({ toolName: "noop" });
		expect(html).not.toContain("<button");
		expect(html).toContain("noop");
	});

	test("marks a failing call as an error with the alert icon", () => {
		const html = render({ isError: true, output: "not found", toolName: "read_file" });
		expect(html).toContain("text-destructive");
		expect(html).toContain("lucide-x");
		expect(html).toContain("not found");
		expectNoEmbeddedScrolling(html);
	});

	test("spins a loader while a tool is running and checks a completed one", () => {
		const running = render({ state: "running", toolName: "web_search" });
		expect(running).toContain("animate-spin");
		expect(running).toContain("lucide-loader-circle");
		const done = render({ state: "complete", toolName: "web_search" });
		expect(done).toContain("lucide-check");
		expect(done).not.toContain("animate-spin");
	});

	test("draws a queued call as a dashed circle and an interrupted one as an amber pause", () => {
		const queued = render({ state: "pending", toolName: "sticker_send" });
		expect(queued).toContain("lucide-loader-circle");
		const idle = render({ toolName: "sticker_send" });
		expect(idle).toContain("lucide-circle");
		expect(idle).toContain("stroke-dasharray");
		const interrupted = render({ state: "interrupted", toolName: "sticker_send" });
		expect(interrupted).toContain("lucide-pause");
		expect(interrupted).toContain("text-warning");
	});

	test("shows the mono duration at the end of the row", () => {
		const html = render({ durationLabel: "0.8s", state: "complete", toolName: "geo_lookup" });
		expect(html).toContain("0.8s");
		expect(html).toContain("font-mono");
	});

	test("shows an explicit muted No output label for a completed empty result", () => {
		const html = render({ output: "", state: "complete", toolName: "read" });
		expect(html).toContain("No output");
		expect(html).toContain("italic");
	});

	test("expands long output inline without an inner scroller", () => {
		const lines = Array.from({ length: 40 }, (_, index) => `line ${index}`).join("\n");
		const html = render({ output: lines, state: "complete", toolName: "read" });
		expect(html).toContain("Show all (40 lines)");
		expect(html).toContain("whitespace-pre-wrap");
		expect(html).toContain("break-words");
		expectNoEmbeddedScrolling(html);
	});

	test("renders short output without a show-all toggle", () => {
		const html = render({ output: "one line", state: "complete", toolName: "read" });
		expect(html).not.toContain("Show all");
	});
});
