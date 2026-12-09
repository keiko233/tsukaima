import { describe, expect, mock, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";

// Paraglide compiles messages through a Vite virtual module, which Bun's test runner cannot
// resolve. Stub the three labels this component reads so the test asserts the real render path.
mock.module("@/paraglide/messages", () => ({
	m: {
		run_activity_hide: () => "Hide activity",
		run_activity_show: () => "Show activity",
		run_activity_summary: ({
			rounds,
			tools,
			seconds,
		}: {
			rounds: string;
			tools: string;
			seconds: string;
		}) => `${rounds} rounds · ${tools} tools · ${seconds}s`,
		live_run_active_label: () => "Tsukaima is working",
		live_run_failed: () => "\u8fd0\u884c\u5931\u8d25",
		live_run_model_call: ({ call }: { call: number }) => `Model call ${call}`,
		live_run_model_done: () => "Done",
		live_run_model_failed: () => "Failed",
		live_run_model_retry: () => "Retrying",
		live_run_model_running: () => "Running",
		live_run_working: () => "\u601d\u8003\u4e2d\u2026",
		live_run_phase_queued: () => "\u601d\u8003\u4e2d\u2026",
		live_run_phase_retry: () => "\u6a21\u578b\u91cd\u8bd5\u4e2d\u2026",
		live_run_phase_thinking: () => "\u601d\u8003\u4e2d\u2026",
		live_run_phase_tool_calls: () => "\u751f\u6210\u5de5\u5177\u8c03\u7528\u2026",
		live_run_phase_tools: () => "\u6267\u884c\u5de5\u5177\u2026",
		live_run_phase_writing: () => "\u8f93\u51fa\u4e2d\u2026",
		live_run_phase_settled: () => "\u5b8c\u6210",
		live_run_tool_preparing: () => "\u751f\u6210\u8c03\u7528\u2026",
		message_sender_tsukaima: () => "Tsukaima",
		run_round_label: ({ n }: { n: number }) => `Round ${n}`,
		run_round_model: () => "Model",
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
import type { LiveRunState } from "@tsukaima/contracts";

function run(overrides: Partial<LiveRunState> = {}): LiveRunState {
	return {
		partialText: undefined,
		failure: undefined,
		settled: false,
		startedAtMs: 1_000,
		sessionId: "session-1",
		tools: [],
		turns: 0,
		...overrides,
	};
}

// Import after the mock is registered: the component resolves `@/paraglide/messages` at module
// load, and the virtual module does not exist under Bun's test runner.
const { LiveRunMessage } = await import("./live-run-message");

const render = (state: LiveRunState, now = 5_000, deliveredTexts: readonly string[] = []) =>
	renderToStaticMarkup(<LiveRunMessage deliveredTexts={deliveredTexts} now={now} run={state} />);

describe("LiveRunMessage", () => {
	// A run that has not streamed a token yet must still be visible: this is the state that
	// previously looked like a hung bot, because nothing rendered until the answer settled.
	test("renders a working state before any text arrives", () => {
		const html = render(run());
		expect(html).toContain("思考中");
		expect(html).toContain("Tsukaima");
	});

	test("renders streamed partial text", () => {
		const html = render(run({ partialText: "The answer streams" }));
		expect(html).toContain("The answer streams");
		expect(html).toContain("思考中");
	});

	test("hides text already delivered as its own mid-turn bubble", () => {
		const html = render(run({ partialText: "First line\nSecond line" }), 5_000, ["First line"]);
		expect(html).not.toContain("First line");
		expect(html).toContain("Second line");

		const complete = render(run({ partialText: "First line" }), 5_000, ["First line"]);
		expect(complete).not.toContain("First line");

		// A mention inside a longer line is not a delivered prefix and stays visible.
		const mentioned = render(run({ partialText: "Say hello now" }), 5_000, ["hello"]);
		expect(mentioned).toContain("Say hello now");
	});

	test("renders workspace output as Markdown without loading external images", () => {
		const html = renderToStaticMarkup(
			<LiveRunMessage
				markdown
				now={5_000}
				run={run({
					partialText: "## Summary\n\n- **Ready**\n\n![example](https://example.invalid/image.png)",
					steps: [{ kind: "text", text: "Reading `demo.ts`." }],
				})}
			/>,
		);
		expect(html).toContain("<h2>Summary</h2>");
		expect(html).toContain("<strong>Ready</strong>");
		expect(html).toContain("<code>demo.ts</code>");
		expect(html).toContain("<span>example</span>");
		expect(html).not.toContain("https://example.invalid/image.png");
	});

	test("renders elapsed seconds from the run start", () => {
		// 4s of wall clock from `startedAtMs` to `now`.
		const html = render(run({ startedAtMs: 1_000 }), 5_000);
		expect(html).toContain("4s");
	});

	// Reasoning streams before the answer exists. Without it a run is a bare spinner, and a
	// thinking model is indistinguishable from a stuck one.
	test("streams the model's reasoning while it works", () => {
		const html = render(run({ partialThinking: "checking the logs first" }));
		expect(html).toContain("checking the logs first");
		expect(html).toContain("Thinking");
	});

	test("shows activity above the answer, not after it", () => {
		const html = render(run({ partialText: "the answer", partialThinking: "the reasoning" }));
		// The reasoning row must precede the answer text in document order.
		expect(html.indexOf("the reasoning")).toBeLessThan(html.indexOf("the answer"));
	});

	test("keeps the assistant turn on the left", () => {
		const html = render(run({ partialText: "hi" }));
		// `flex-row` puts the avatar first and the content after it; the operator's own turns
		// are the ones that reverse.
		expect(html).not.toContain("flex-row-reverse");
	});

	test("renders a tool call as an activity step", () => {
		const html = render(
			run({
				partialText: "searching",
				tools: [{ callId: "call-1", status: "running", toolName: "web_search" }],
			}),
		);
		expect(html).toContain("web_search");
	});

	// The live view is a run, not a single request: every finished model call and tool call stays
	// visible while the next request streams.
	test("renders the complete call chain before the current activity", () => {
		const html = render(
			run({
				partialThinking: "now checking the result",
				steps: [
					{
						attempt: 1,
						call: 1,
						endedAtMs: 3_000,
						kind: "model",
						modelId: "model-1",
						startedAtMs: 1_000,
						status: "done",
					},
					{ kind: "thinking", text: "first I search" },
					{
						argumentsText: '{"query":"tsukaima"}',
						isError: false,
						kind: "tool",
						output: "two hits",
						toolName: "web_search",
					},
				],
			}),
		);
		expect(html).toContain("Model call 1");
		expect(html).toContain("first I search");
		expect(html).toContain("web_search");
		expect(html).toContain("now checking the result");
		expect(html.indexOf("first I search")).toBeLessThan(html.indexOf("now checking the result"));
	});

	test("renders every round's reasoning, not only the current round", () => {
		const html = render(
			run({
				partialThinking: "third thought",
				steps: [
					{ kind: "thinking", text: "first thought" },
					{
						attempt: 1,
						call: 2,
						kind: "model",
						startedAtMs: 1_000,
						status: "running",
					},
					{ kind: "thinking", text: "second thought" },
				],
			}),
		);
		expect(html).toContain("first thought");
		expect(html).toContain("second thought");
		expect(html).toContain("third thought");
	});

	test("renders a tool call the model is still emitting", () => {
		const html = render(
			run({
				draftTools: [
					{
						argumentsText: '{"query":"elai',
						callId: "call-1",
						toolName: "web_search",
					},
				],
				phase: "tool_calls",
			}),
		);
		expect(html).toContain("web_search");
		expect(html).toContain("elai");
		expect(html).toContain("\u751f\u6210\u5de5\u5177\u8c03\u7528");
	});

	test("shows a retrying model phase instead of waiting for the model", () => {
		const html = render(
			run({
				phase: "retry",
				retry: { at: 4_000, error: "upstream 500" },
			}),
		);
		expect(html).toContain("\u6a21\u578b\u91cd\u8bd5\u4e2d");
	});

	test("renders a failure instead of the working label", () => {
		const html = render(run({ failure: "model_error: upstream 500" }));
		expect(html).toContain("运行失败");
		expect(html).toContain("model_error: upstream 500");
		expect(html).not.toContain("思考中");
	});

	// A failed run keeps whatever text it produced, so the user can see how far it got.
	test("keeps partial text on a failed run", () => {
		const html = render(run({ failure: "aborted", partialText: "half an ans" }));
		expect(html).toContain("half an ans");
		expect(html).toContain("运行失败");
	});

	test("does not repeat the partial answer as a completed step", () => {
		const html = render(
			run({
				failure: "aborted",
				partialText: "half an ans",
				steps: [{ kind: "text", text: "half an ans" }],
			}),
		);
		expect(html.split("half an ans")).toHaveLength(2);
	});
	test("groups structured rounds and renders the active round after them", () => {
		const html = render(
			run({
				partialText: "active output",
				partialThinking: "active thought",
				rounds: [
					{
						durationMs: 1_200,
						intermediateText: "interlude",
						model: { modelId: "model-1", providerId: "provider-1" },
						roundIndex: 0,
						stopReason: "toolUse",
						thinking: "round one thought",
						toolCalls: [
							{
								argumentsText: '{"q":"x"}',
								isError: false,
								output: "hit",
								toolName: "web_search",
							},
						],
					},
					{
						roundIndex: 1,
						stopReason: "stop",
						thinking: "round two thought",
						toolCalls: [],
					},
				],
			}),
		);
		expect(html).toContain("Round 1");
		expect(html).toContain("Round 2");
		expect(html).toContain("Round 3");
		expect(html).toContain("model-1");
		expect(html).toContain("1.2s");
		expect(html).toContain("round one thought");
		expect(html).toContain("round two thought");
		expect(html).toContain("web_search");
		expect(html).toContain("interlude");
		expect(html).toContain("Tools");
		expect(html).toContain("active thought");
		expect(html).toContain("active output");
		expect(html.indexOf("round two thought")).toBeLessThan(html.indexOf("active thought"));
	});

	test("renders stop-reason pills on aborted rounds", () => {
		const html = render(
			run({
				rounds: [
					{
						roundIndex: 0,
						stopReason: "aborted",
						thinking: "stopped",
						toolCalls: [],
					},
				],
			}),
		);
		expect(html).toContain("Aborted");
	});

	test("renders steered and interrupted segment statuses", () => {
		expect(render(run({ rounds: [], status: "steered" }))).toContain("Steered");
		expect(render(run({ rounds: [], status: "interrupted" }))).toContain("Interrupted");
	});

	test("uses semantic status colors, never red for a settled run", () => {
		const settled = render(run({ rounds: [], settled: true }));
		expect(settled).not.toContain("text-destructive");
		expect(settled).toContain("text-muted-foreground");

		const working = render(run({ rounds: [] }));
		expect(working).not.toContain("text-destructive");
		expect(working).toContain("text-primary");

		const retry = render(run({ phase: "retry", retry: { at: 4_000, error: "x" } }));
		expect(retry).toContain("text-warning");
		expect(retry).not.toContain("text-destructive");

		const steered = render(run({ rounds: [], status: "steered" }));
		expect(steered).toContain("text-amber-600");
		expect(steered).not.toContain("text-destructive");

		const interrupted = render(run({ rounds: [], status: "interrupted" }));
		expect(interrupted).toContain("text-amber-600");
		expect(interrupted).not.toContain("text-destructive");

		const failed = render(run({ failure: "boom" }));
		expect(failed).toContain("text-destructive");
	});

	test("does not render a second bubble for the folded phase activity", () => {
		const html = render(run({ partialText: "answer" }));
		expect(html.match(/data-slot="message"/g)?.length).toBe(1);
	});

	test("shows the turn-activity summary while streaming", () => {
		const html = render(
			run({
				partialText: "answer",
				rounds: [{ roundIndex: 0, stopReason: "stop", toolCalls: [] }],
			}),
		);
		expect(html).toContain("rounds");
		expect(html).toContain("tools");
	});

	test("renders the in-flight active round with tools and draft tools", () => {
		const html = render(
			run({
				draftTools: [
					{ argumentsText: '{"query":"elai', callId: "draft-1", toolName: "web_search" },
				],
				partialText: "streaming answer",
				partialThinking: "streaming thought",
				rounds: [],
				tools: [
					{
						argumentsText: '{"path":"README.md"}',
						callId: "tool-1",
						output: "",
						status: "running",
						toolName: "read",
					},
				],
			}),
		);
		expect(html).toContain("streaming thought");
		expect(html).toContain("streaming answer");
		expect(html).toContain("web_search");
		expect(html).toContain("read");
		expect(html.indexOf("streaming thought")).toBeLessThan(html.indexOf("streaming answer"));
	});
});
