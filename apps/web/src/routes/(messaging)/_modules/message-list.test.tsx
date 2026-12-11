import { describe, expect, mock, test } from "bun:test";
import { renderToStaticMarkup } from "react-dom/server";
import type { UIMessage } from "@tanstack/ai/client";
import { TSUKAIMA_ACTIVITY } from "@/lib/tanstack-ai/tsukaima-messages";

mock.module("@/paraglide/messages", () => ({
	m: {
		run_card_earlier: ({ n }: { n: number }) => `Show ${n} earlier steps`,
		run_card_interrupt_action: () => "Interrupt",
		run_card_step: ({ n }: { n: number }) => `Step ${n}`,
		run_card_steer_action: () => "Steer",
		run_card_steps: ({ n }: { n: number }) => `${n} steps`,
		run_steps_summary: () => "Steps",
		delivery_accepted: () => "Accepted",
		delivery_failed: () => "Failed",
		delivery_mode: () => "Delivery mode",
		delivery_pending: () => "Pending",
		delivery_received: () => "Received",
		delivery_sent: () => "Sent",
		delivery_uncertain: () => "Uncertain",
		loading: () => "Loading",
		message_delivery_follow_up: () => "Follow-up",
		message_delivery_interrupt: () => "Interrupt",
		message_delivery_steer: () => "Steer",
		message_image: () => "Image",
		message_media_unavailable_hint: () => "Unavailable",
		message_reply_unavailable: () => "Reply unavailable",
		message_sender_tsukaima: () => "Tsukaima",
		message_sender_unknown: () => "Unknown sender",
		message_sender_webui: () => "WebUI",
		message_sticker: () => "Sticker",
		message_sticker_unavailable: () => "Sticker unavailable",
		message_image_unavailable: () => "Image unavailable",
		message_unsupported: () => "Unsupported message",
		messages_empty: () => "No messages",
		reply_decision_ambient: () => "No reply",
		reply_decision_confidence: () => "confidence",
		reply_decision_cooldown: () => "cooldown",
		reply_decision_gate_fallback: () => "fallback",
		reply_decision_gate_reply: () => "reply",
		reply_decision_gate_skip: () => "skip",
		reply_decision_lurk: () => "Lurking",
		reply_decision_show: () => "Show decision",
		reply_decision_trigger: () => "Trigger",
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
		run_round_label: ({ n }: { n: number }) => `Round ${n}`,
		run_round_stop_aborted: () => "Aborted",
		run_round_stop_error: () => "Error",
		run_segment_status_completed: () => "Completed",
		run_segment_status_failed: () => "Failed",
		run_segment_status_interrupted: () => "Interrupted",
		run_segment_status_running: () => "Running",
		run_segment_status_steered: () => "Steered",
		run_segment_status_suppressed: () => "Shown inline",
		run_segment_title: () => "Run",
		run_segment_trigger_follow_up: () => "Follow-up",
		run_segment_trigger_initial: () => "Initial",
		run_segment_trigger_steer: () => "Steer",
		run_step_text: () => "Output",
		run_step_thinking: () => "Thinking",
		tab_chats: () => "Chats",
		thinking_streaming: () => "Thinking…",
		tool_call_input: () => "Input",
		tool_call_no_output: () => "No output",
		tool_call_output: () => "Output",
		tool_call_show_all: ({ lines }: { lines: number }) => `Show all (${lines} lines)`,
		tool_call_show_less: () => "Show less",
		live_run_phase_queued: () => "Requesting model…",
		live_run_phase_retry: () => "Retrying model…",
		live_run_phase_thinking: () => "Thinking…",
		live_run_phase_tool_calls: () => "Preparing tool call…",
		live_run_phase_tools: () => "Running tools…",
		live_run_phase_writing: () => "Writing…",
		live_run_phase_settled: () => "Done",
		live_run_failed: () => "Run failed",
	},
}));

mock.module("@tanstack/react-virtual", () => ({
	useVirtualizer: ({ count }: { count: number }) => ({
		getTotalSize: () => count * 100,
		getVirtualItems: () =>
			Array.from({ length: count }, (_, index) => ({
				index,
				key: index,
				start: index * 100,
			})),
		measureElement: () => {},
		scrollToIndex: () => {},
	}),
}));

const passthrough = ({ children }: { children?: React.ReactNode }) => <div>{children}</div>;

mock.module("@tsukaima/ui/components/agents/message", () => {
	return {
		Message: passthrough,
		MessageAvatar: passthrough,
		MessageBubble: passthrough,
		MessageBubbleContent: passthrough,
		MessageContent: passthrough,
		MessageFooter: passthrough,
		MessageHeader: passthrough,
		MessageScroller: ({ children }: { children?: React.ReactNode }) => <div>{children}</div>,
	};
});

const { MessageList, buildDisplayRows } = await import("./message-list");
const { UiMessageRow } = await import("./ui-message-view");

function meta(overrides: Partial<Record<string, unknown>> = {}) {
	return {
		tsukaima: {
			deliveryMode: null,
			deliveryStatus: "sent",
			direction: "inbound",
			durableEntryId: null,
			kind: "webui",
			messageId: "m1",
			platformMessageId: null,
			replyToMessageId: null,
			runId: null,
			segmentIndex: null,
			senderDisplayName: "Synthetic Person",
			senderExternalId: "person-1",
			senderKind: "human",
			seq: 1,
			triggerClassification: "direct",
			...overrides,
		},
	};
}

function userMessage(overrides: Partial<UIMessage> = {}): UIMessage {
	return {
		createdAt: new Date("2026-01-01T00:00:01.000Z"),
		id: "u1",
		metadata: meta(),
		parts: [{ content: "hello there", type: "text" }],
		role: "user",
		...overrides,
	} as UIMessage;
}

function assistantMessage(
	parts: UIMessage["parts"],
	overrides: Partial<UIMessage> = {},
): UIMessage {
	return {
		createdAt: new Date("2026-01-01T00:00:02.000Z"),
		id: "a1",
		metadata: meta({ senderKind: "assistant", senderDisplayName: "" }),
		parts,
		role: "assistant",
		...overrides,
	} as UIMessage;
}

const FORBIDDEN = ["overflow-auto", "overflow-y-auto", "max-h-80", "max-h-64"];
function expectNoEmbeddedScrolling(html: string) {
	for (const token of FORBIDDEN) expect(html).not.toContain(token);
}

describe("MessageList (UIMessage)", () => {
	test("renders the sender name from UIMessage metadata", () => {
		const html = renderToStaticMarkup(
			<UiMessageRow
				active={false}
				grouped={false}
				markdown={false}
				message={userMessage()}
				now={0}
			/>,
		);
		expect(html).toContain("Synthetic Person");
		expect(html).toContain("hello there");
	});

	test("renders thinking, a tool call, its output, and the answer", () => {
		const html = renderToStaticMarkup(
			<UiMessageRow
				active
				grouped={false}
				markdown={false}
				message={assistantMessage([
					{
						activityType: TSUKAIMA_ACTIVITY.round,
						content: { active: true, roundIndex: 0 },
						type: "activity",
					},
					{ content: "let me check", type: "thinking" },
					{
						arguments: '{"path":"README.md"}',
						id: "call-1",
						name: "read",
						state: "complete",
						type: "tool-call",
					},
					{
						content: "file contents",
						state: "complete",
						toolCallId: "call-1",
						type: "tool-result",
					},
					{ activityType: TSUKAIMA_ACTIVITY.answer, content: {}, type: "activity" },
					{ content: "Here is the answer", type: "text" },
				])}
				now={0}
			/>,
		);
		expect(html).toContain("let me check");
		expect(html).toContain("read");
		expect(html).toContain("README.md");
		expect(html).toContain("file contents");
		expect(html).toContain("Here is the answer");
		expectNoEmbeddedScrolling(html);
	});

	test("shows an explicit No output label for a completed empty tool result", () => {
		const html = renderToStaticMarkup(
			<UiMessageRow
				active
				grouped={false}
				markdown={false}
				message={assistantMessage([
					{ activityType: TSUKAIMA_ACTIVITY.round, content: { roundIndex: 0 }, type: "activity" },
					{
						arguments: '{"path":"empty.ts"}',
						id: "call-1",
						name: "read",
						state: "complete",
						type: "tool-call",
					},
					{ content: "", state: "complete", toolCallId: "call-1", type: "tool-result" },
				])}
				now={0}
			/>,
		);
		expect(html).toContain("No output");
		expectNoEmbeddedScrolling(html);
	});

	test("folds the standalone phase activity into the active assistant status header", () => {
		const phase: UIMessage = {
			createdAt: new Date(),
			id: "activity:session-1:phase",
			parts: [
				{
					activityType: TSUKAIMA_ACTIVITY.phase,
					content: { phase: "thinking", settled: false, startedAtMs: 1_000 },
					type: "activity",
				},
			],
			role: "activity",
		} as UIMessage;
		const assistant = assistantMessage(
			[
				{ activityType: TSUKAIMA_ACTIVITY.answer, content: {}, type: "activity" },
				{ content: "streaming answer", type: "text" },
			],
			{ id: "live:seg-1" },
		);
		const { rows, phase: folded } = buildDisplayRows(
			[userMessage(), assistant, phase],
			"session-1",
			true,
			false,
		);
		expect(rows).toHaveLength(2);
		expect(rows.some((row) => row.message.id === "activity:session-1:phase")).toBe(false);
		expect(folded).toMatchObject({ phase: "thinking", settled: false });
		expect(rows[1]?.active).toBe(true);

		const html = renderToStaticMarkup(
			<UiMessageRow
				active
				grouped={false}
				markdown={false}
				message={assistant}
				now={5_000}
				phase={folded}
			/>,
		);
		// One bubble, and the phase label is the header status — not a second row.
		expect(html.match(/data-slot="message"/g) ?? []).toHaveLength(0);
		expect(html).toContain("Thinking…");
		expect(html).toContain("streaming answer");
	});

	test("renders a lightweight working header when no assistant bubble exists yet", () => {
		const phase: UIMessage = {
			createdAt: new Date(),
			id: "activity:session-1:phase",
			parts: [
				{
					activityType: TSUKAIMA_ACTIVITY.phase,
					content: { phase: "queued", settled: false, startedAtMs: 1_000 },
					type: "activity",
				},
			],
			role: "activity",
		} as UIMessage;
		const html = renderToStaticMarkup(
			<MessageList
				hasOlder={false}
				isLoading
				loadingOlder={false}
				messages={[userMessage(), phase]}
				now={5_000}
				onLoadOlder={() => {}}
				sessionGenerating
				sessionId="session-1"
			/>,
		);
		expect(html).toContain("Requesting model…");
		expect(html).toContain("hello there");
		expectNoEmbeddedScrolling(html);
	});

	test("renders an empty transcript without embedded scrolling", () => {
		const html = renderToStaticMarkup(
			<MessageList
				hasOlder={false}
				isLoading={false}
				loadingOlder={false}
				messages={[]}
				now={0}
				onLoadOlder={() => {}}
				sessionGenerating={false}
				sessionId="session-1"
			/>,
		);
		expect(html).toContain("No messages");
		expectNoEmbeddedScrolling(html);
	});

	test("renders trailing streamed TextPart as the main answer even without an explicit answer marker", () => {
		const thinkingHtml = renderToStaticMarkup(
			<UiMessageRow
				active
				grouped={false}
				markdown={false}
				message={assistantMessage([{ content: "thinking step", type: "thinking" }], {
					id: "live:seg-stream",
				})}
				now={5_000}
				phase={{ phase: "thinking", settled: false, startedAtMs: 1_000 }}
			/>,
		);
		expect(thinkingHtml).toContain("thinking step");
		expectNoEmbeddedScrolling(thinkingHtml);

		const html = renderToStaticMarkup(
			<UiMessageRow
				active
				grouped={false}
				markdown={false}
				message={assistantMessage(
					[
						{ content: "thinking step", type: "thinking" },
						{ content: "Live streamed reply", type: "text" },
					],
					{ id: "live:seg-stream" },
				)}
				now={5_000}
				phase={{ phase: "writing", settled: false, startedAtMs: 1_000 }}
			/>,
		);
		expect(html).toContain("Thinking");
		expect(html).toContain("Live streamed reply");
		// Main streaming bubble shows the pulsing cursor rather than labelling it as intermediate output.
		expect(html).not.toContain(">Output<");
		expectNoEmbeddedScrolling(html);
	});

	test("renders system and scheduler messages as Markdown even on chat surfaces", () => {
		const systemMessage = userMessage({
			id: "sys-1",
			metadata: meta({
				direction: "system",
				kind: "webui",
				senderDisplayName: "Tsukaima scheduler",
				senderExternalId: "tsukaima-system",
				senderKind: "human",
			}),
			parts: [
				{
					content: "[Workspace subagent finished]\nsummary:\n## Report\n\n**Status:** `ok`",
					type: "text",
				},
			],
		});
		const html = renderToStaticMarkup(
			<UiMessageRow
				active={false}
				grouped={false}
				markdown={false}
				message={systemMessage}
				now={0}
			/>,
		);
		expect(html).toContain("<h2>Report</h2>");
		expect(html).toContain("<strong>Status:</strong>");
		expect(html).toContain("<code>ok</code>");

		const plainUserHtml = renderToStaticMarkup(
			<UiMessageRow
				active={false}
				grouped={false}
				markdown={false}
				message={userMessage({
					parts: [{ content: "## Not a heading", type: "text" }],
				})}
				now={0}
			/>,
		);
		expect(plainUserHtml).not.toContain("<h2>");
		expect(plainUserHtml).toContain("## Not a heading");
	});

	test("renders nested subagent output as Markdown even when chat markdown is off", () => {
		const html = renderToStaticMarkup(
			<UiMessageRow
				active={false}
				grouped={false}
				markdown={false}
				message={assistantMessage([
					{
						activityType: TSUKAIMA_ACTIVITY.subagent,
						content: {
							id: "sub-1",
							name: "workspace-worker",
							parts: [{ text: "Checked **config** and `index.ts`.", type: "text" }],
							status: "done",
						},
						type: "activity",
					},
				])}
				now={0}
			/>,
		);
		expect(html).toContain("<strong>config</strong>");
		expect(html).toContain("<code>index.ts</code>");
	});
});
