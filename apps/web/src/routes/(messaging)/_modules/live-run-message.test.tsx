import { describe, expect, mock, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import type { HarnessLiveTurn } from "@/lib/use-harness-session";

// Paraglide compiles messages through a Vite virtual module, which Bun's test runner cannot
// resolve. Stub the labels this component reads so the test asserts the real render path.
mock.module("@/paraglide/messages", () => ({
	m: {
		run_card_earlier: ({ n }: { n: number }) => `Show ${n} earlier steps`,
		run_card_interrupt_action: () => "Interrupt",
		run_card_step: ({ n }: { n: number }) => `Step ${n}`,
		run_card_steer_action: () => "Steer",
		run_card_steps: ({ n }: { n: number }) => `${n} steps`,
		live_run_failed: () => "运行失败",
		live_run_model_failed: () => "Failed",
		live_run_model_retry: () => "Retrying",
		live_run_model_running: () => "Running",
		live_run_phase_queued: () => "思考中…",
		live_run_phase_retry: () => "模型重试中…",
		live_run_phase_settled: () => "完成",
		live_run_phase_thinking: () => "思考中…",
		live_run_phase_tool_calls: () => "生成工具调用…",
		live_run_phase_tools: () => "执行工具…",
		live_run_phase_writing: () => "输出中…",
		live_run_tool_preparing: () => "生成调用…",
		live_run_working: () => "思考中…",
		message_sender_tsukaima: () => "Tsukaima",
		run_activity_hide: () => "Hide activity",
		run_activity_show: () => "Show activity",
		run_activity_summary: () => "activity",
		run_round_label: ({ n }: { n: number }) => `Round ${n}`,
		run_round_stop_aborted: () => "Aborted",
		run_round_stop_error: () => "Error",
		run_round_tools: () => "Tools",
		run_segment_status_interrupted: () => "Interrupted",
		run_segment_status_steered: () => "Steered",
		run_step_text: () => "Output",
		run_step_thinking: () => "Thinking",
		run_steps_show: () => "Show steps",
		run_steps_summary: () => "Steps",
		thinking_streaming: () => "Thinking…",
		tool_call_input: () => "Input",
		tool_call_no_output: () => "No output",
		tool_call_output: () => "Output",
		tool_call_show_all: ({ lines }: { lines: number }) => `Show all (${lines} lines)`,
		tool_call_show_less: () => "Show less",
	},
}));

function turn(overrides: Partial<HarnessLiveTurn> = {}): HarnessLiveTurn {
	return {
		activities: [],
		connection: "open",
		parts: [],
		queuedTurns: 0,
		startedAtMs: 1_000,
		status: "running",
		threadId: "thread-1",
		waitingInputs: [],
		...overrides,
	};
}

const { LiveRunMessage } = await import("./live-run-message");

const render = (state: HarnessLiveTurn, now = 5_000, deliveredTexts: readonly string[] = []) =>
	renderToStaticMarkup(<LiveRunMessage deliveredTexts={deliveredTexts} now={now} turn={state} />);

const FORBIDDEN = ["overflow-auto", "overflow-y-auto", "max-h-80", "max-h-64"];
function expectNoEmbeddedScrolling(html: string) {
	for (const token of FORBIDDEN) expect(html).not.toContain(token);
}

describe("LiveRunMessage", () => {
	test("renders a working state before any parts arrive", () => {
		const html = render(turn());
		expect(html).toContain("思考中");
		expect(html).toContain("Tsukaima");
	});

	test("renders streamed partial text", () => {
		const html = render(turn({ parts: [{ text: "The answer streams", type: "text" }] }));
		expect(html).toContain("The answer streams");
		expect(html).toContain("输出中");
	});

	test("hides text already delivered as its own mid-turn bubble", () => {
		const html = render(
			turn({ parts: [{ text: "First line\nSecond line", type: "text" }] }),
			5_000,
			["First line"],
		);
		expect(html).not.toContain("First line");
		expect(html).toContain("Second line");

		const complete = render(turn({ parts: [{ text: "First line", type: "text" }] }), 5_000, [
			"First line",
		]);
		expect(complete).not.toContain("First line");
	});

	test("renders workspace output as Markdown without loading external images", () => {
		const html = renderToStaticMarkup(
			<LiveRunMessage
				markdown
				now={5_000}
				turn={turn({
					parts: [
						{ text: "Reading `demo.ts`.", type: "text" },
						{
							args: { path: "demo.ts" },
							argsText: '{"path":"demo.ts"}',
							id: "call-1",
							name: "read",
							result: "ok",
							status: "done",
							type: "tool-call",
						},
						{
							text: "## Summary\n\n- **Ready**\n\n![example](https://example.invalid/image.png)",
							type: "text",
						},
					],
				})}
			/>,
		);
		expect(html).toContain("<h2>Summary</h2>");
		expect(html).toContain("<strong>Ready</strong>");
		expect(html).toContain("<code>demo.ts</code>");
		expect(html).toContain("<span>example</span>");
		expect(html).not.toContain("https://example.invalid/image.png");
	});

	test("renders elapsed seconds from the turn start", () => {
		const html = render(turn({ startedAtMs: 1_000 }), 5_000);
		expect(html).toContain("4s");
	});

	test("streams reasoning before the answer in document order", () => {
		const html = render(
			turn({
				parts: [
					{ text: "the reasoning", type: "reasoning" },
					{ text: "the answer", type: "text" },
				],
			}),
		);
		expect(html).toContain("Thinking");
		expect(html.indexOf("the reasoning")).toBeLessThan(html.indexOf("the answer"));
	});

	test("keeps the assistant turn on the left", () => {
		const html = render(turn({ parts: [{ text: "hi", type: "text" }] }));
		expect(html).not.toContain("flex-row-reverse");
	});

	test("renders preparing and executing tool calls with settled results intact", () => {
		const preparing = render(
			turn({
				parts: [
					{
						args: undefined,
						argsText: '{"query":"tsukaima',
						id: "call-1",
						name: "web_search",
						status: "running",
						type: "tool-call",
					},
				],
			}),
		);
		expect(preparing).toContain("web_search");
		expect(preparing).toContain("tsukaima");
		expect(preparing).toContain("Step 1");
		expect(preparing).toContain("animate-spin");

		const settledAndNext = render(
			turn({
				parts: [
					{ text: "first thought", type: "reasoning" },
					{
						args: { query: "tsukaima" },
						argsText: '{"query":"tsukaima"}',
						id: "call-1",
						name: "web_search",
						result: "two hits",
						status: "done",
						type: "tool-call",
					},
					{ text: "second thought", type: "reasoning" },
					{ text: "final answer", type: "text" },
				],
			}),
		);
		expect(settledAndNext).toContain("first thought");
		expect(settledAndNext).toContain("web_search");
		expect(settledAndNext).toContain("two hits");
		expect(settledAndNext).toContain("second thought");
		expect(settledAndNext).toContain("final answer");
		expect(settledAndNext.indexOf("first thought")).toBeLessThan(
			settledAndNext.indexOf("second thought"),
		);
	});

	test("renders an error while preserving partial parts", () => {
		const html = render(
			turn({
				error: "model_error: upstream 500",
				parts: [{ text: "half an answer", type: "text" }],
				status: "idle",
			}),
		);
		expect(html).toContain("model_error: upstream 500");
		expect(html).toContain("text-destructive");
		expect(html).toContain("half an answer");
		expect(html).not.toContain("思考中");
	});

	test("renders a child agent as a compact nested card with its status and parts", () => {
		const html = render(
			turn({
				parts: [
					{
						id: "agent-1",
						name: "Explore repo",
						parts: [
							{ text: "reading files", type: "reasoning" },
							{ text: "found it", type: "text" },
						],
						status: "done",
						type: "agent",
					},
					{ text: "done", type: "text" },
				],
			}),
		);
		expect(html).toContain("Explore repo");
		expect(html).not.toContain("完成");
		expect(html).toContain("lucide-check");
		expect(html).toContain("reading files");
		expect(html).toContain("found it");
		expectNoEmbeddedScrolling(html);
	});

	test("never embeds a scroller in the transcript", () => {
		const html = render(
			turn({
				parts: [
					{ text: "reason", type: "reasoning" },
					{
						args: { query: "x" },
						argsText: '{"query":"x"}',
						id: "call-1",
						name: "web_search",
						result: "hit",
						status: "done",
						type: "tool-call",
					},
					{ text: "answer", type: "text" },
				],
			}),
		);
		expectNoEmbeddedScrolling(html);
	});
});
