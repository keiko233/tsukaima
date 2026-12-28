import { describe, expect, mock, test } from "bun:test";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { renderToStaticMarkup } from "react-dom/server";
import type { ReactNode } from "react";
import type { UIMessage } from "@tanstack/ai/client";
import { TSUKAIMA_ACTIVITY } from "@/lib/tanstack-ai/tsukaima-messages";

mock.module("@/lib/runtime-url", () => ({
	runtimeUrl: (path: string) => `http://127.0.0.1:7420${path}`,
	runtimeWsUrl: (path: string) => `ws://127.0.0.1:7420${path}`,
}));

mock.module("@/lib/api", () => ({
	client: { admin: { sessions: { runSteps: async () => ({ rounds: [] }) } } },
	orpc: {
		admin: {
			sessions: {
				abort: {
					mutationOptions: () => ({ mutationFn: async () => ({ cancelledPendingOutput: false }) }),
				},
			},
		},
	},
}));

mock.module("@/lib/use-event-stream", () => ({
	useConnection: () => ({
		connected: true,
		disconnected: false,
		lastEventAt: null,
		retry: () => {},
	}),
	useEventStream: () => {},
}));

mock.module("@/lib/toast", () => ({
	errorMessage: (error: unknown) => (error instanceof Error ? error.message : String(error)),
	useToast: () => ({
		dismiss: () => {},
		error: () => "id",
		info: () => "id",
		loading: () => "id",
		show: () => "id",
		success: () => "id",
		update: () => {},
	}),
	useOptionalToast: () => undefined,
}));

mock.module("@/paraglide/messages", () => ({
	m: {
		chats_day_today: () => "Today",
		chats_day_yesterday: () => "Yesterday",
		chats_delivery_failed: () => "Failed to send",
		chats_delivery_pending: () => "Sending",
		chats_delivery_uncertain: () => "Delivery uncertain",
		chats_jump_latest: () => "Jump to latest",
		chats_ledger_done: ({ count, summary }: { count: number; summary: string }) =>
			`${count} steps done: ${summary}`,
		chats_ledger_done_one: ({ count, summary }: { count: number; summary: string }) =>
			`${count} step done: ${summary}`,
		chats_ledger_done_short: ({ count }: { count: number }) => `${count} steps done`,
		chats_ledger_done_short_one: ({ count }: { count: number }) => `${count} step done`,
		chats_ledger_failed: ({ reason }: { reason: string }) => `Run failed: ${reason}`,
		chats_ledger_running: ({ phase, step }: { phase: string; step: number }) =>
			`${phase}, step ${step}`,
		chats_older_failed: () => "Could not load earlier messages",
		chats_reply_decision_view: () => "View decision",
		chats_reply_lurk_plain: () => "Tsukaima stayed out",
		chats_reply_lurk_reason: ({ reason }: { reason: string }) => `Tsukaima stayed out: ${reason}`,
		chats_system_notice: () => "System notice",
		command_abort_done: () => "Aborted",
		command_abort_done_cancelled: () => "Aborted and cancelled",
		command_abort_failed: () => "Abort failed",
		live_run_failed: () => "Run failed",
		live_run_phase_queued: () => "Requesting model",
		live_run_phase_retry: () => "Retrying model",
		live_run_phase_thinking: () => "Thinking",
		live_run_phase_tool_calls: () => "Preparing tool call",
		live_run_phase_tools: () => "Running tools",
		live_run_phase_writing: () => "Writing",
		loading: () => "Loading",
		message_delivery_follow_up: () => "Follow-up",
		message_delivery_interrupt: () => "Interrupt",
		message_delivery_steer: () => "Steer",
		message_image: () => "Image",
		message_image_unavailable: () => "Image unavailable",
		message_media_unavailable_hint: () => "Unavailable",
		message_reply_unavailable: () => "Reply unavailable",
		message_sender_tsukaima: () => "Tsukaima",
		message_sender_unknown: () => "Unknown sender",
		message_sender_webui: () => "WebUI",
		message_sticker: () => "Sticker",
		message_sticker_unavailable: () => "Sticker unavailable",
		message_unsupported: () => "Unsupported message",
		messages_empty: () => "No messages",
		reply_decision_confidence: ({ percent }: { percent: number }) => `${percent}%`,
		reply_decision_cooldown: ({ seconds }: { seconds: number }) => `${seconds}s cooldown`,
		reply_decision_gate_fallback: () => "fallback",
		reply_decision_gate_reply: () => "reply",
		reply_decision_gate_skip: () => "skip",
		reply_decision_trigger: ({ reason }: { reason: string }) => `Trigger: ${reason}`,
		run_card_earlier: ({ n }: { n: number }) => `Show ${n} earlier steps`,
		run_card_interrupt_action: () => "Interrupt",
		run_card_steer_action: () => "Steer",
		run_segment_status_completed: () => "Completed",
		run_segment_status_failed: () => "Failed",
		run_segment_status_interrupted: () => "Interrupted",
		run_segment_status_running: () => "Running",
		run_segment_status_steered: () => "Steered",
		run_segment_status_suppressed: () => "Suppressed",
		run_step_thinking: () => "Thinking",
		run_steps_empty: () => "No steps",
		run_steps_load_failed: () => "Could not load steps",
		run_steps_loading: () => "Loading steps",
		tab_chats: () => "Chats",
		tasks_v2_duration_days: ({ days }: { days: number }) => `${days}d`,
		tasks_v2_duration_hours: ({ hours }: { hours: number }) => `${hours}h`,
		tasks_v2_duration_hours_minutes: ({ hours, minutes }: { hours: number; minutes: number }) =>
			`${hours}h ${minutes}m`,
		tasks_v2_duration_minutes: ({ minutes }: { minutes: number }) => `${minutes}m`,
		tasks_v2_duration_minutes_seconds: ({ minutes, seconds }: { minutes: number; seconds: number }) =>
			`${minutes}m ${seconds}s`,
		tasks_v2_duration_seconds: ({ seconds }: { seconds: number }) => `${seconds}s`,
		tool_call_input: () => "Input",
		tool_call_no_output: () => "No output",
		tool_call_output: () => "Output",
		ui_status_label_interrupted: () => "Interrupted",
		workspace_density_brief: () => "Brief",
		workspace_density_detailed: () => "Detailed",
		workspace_density_standard: () => "Standard",
		workspace_ledger_summary: ({ duration, step }: { duration: string; step: number }) =>
			`Step ${step}, ${duration} total`,
		workspace_ledger_summary_no_duration: ({ step }: { step: number }) => `Step ${step}`,
		workspace_stop_action: () => "Stop",
	},
}));

const { formatDurationLabel, formatLiveTimer } = await import("./transcript-density");
const { TranscriptMessageRow } = await import("./message-row");
const { LazyTranscriptLedger, TranscriptLedger } = await import("./transcript-ledger");
const { computeTranscriptDayDividers } = await import("./transcript");
const { buildDisplayRows, parseAssistant, sameSender } = await import("./transcript-parse");
const { mapTimeline } = await import("@/lib/tanstack-ai/tsukaima-messages");

function meta(overrides: Partial<Record<string, unknown>> = {}) {
	return {
		tsukaima: {
			deliveryMode: null,
			deliveryStatus: "sent",
			direction: "inbound",
			durableEntryId: null,
			kind: "group",
			messageId: "m1",
			platformMessageId: null,
			replyToMessageId: null,
			runId: null,
			segmentIndex: null,
			senderDisplayName: "Synthetic Member",
			senderExternalId: "member-1",
			senderKind: "human",
			seq: 1,
			triggerClassification: "direct",
			...overrides,
		},
	};
}

function renderRow(node: ReactNode): string {
	const queryClient = new QueryClient({
		defaultOptions: { queries: { retry: false } },
	});
	return renderToStaticMarkup(
		<QueryClientProvider client={queryClient}>{node}</QueryClientProvider>,
	);
}

describe("transcript density and timers", () => {
	test("formats live m:ss timer and durations", () => {
		expect(formatLiveTimer(0)).toBe("0:00");
		expect(formatLiveTimer(24)).toBe("0:24");
		expect(formatLiveTimer(125)).toBe("2:05");
		expect(formatDurationLabel(0)).toBeUndefined();
		expect(formatDurationLabel(450)).toBeUndefined();
		expect(formatDurationLabel(18_200)).toBe("18s");
		expect(formatDurationLabel(562_000)).toBe("9m 22s");
	});
});

describe("TranscriptMessageRow", () => {
	test("shows plain delivered text for external chats (P-CH-07)", () => {
		const msg = {
			createdAt: new Date("2026-01-01T00:00:01.000Z"),
			id: "m1",
			metadata: meta(),
			parts: [{ content: "## Literal heading", type: "text" }],
			role: "user",
		} as UIMessage;
		const html = renderRow(
			<TranscriptMessageRow
				active={false}
				grouped={false}
				markdown={false}
				message={msg}
				now={0}
			/>,
		);
		expect(html).not.toContain("<h2>");
		expect(html).toContain("## Literal heading");
		expect(html).toContain("Synthetic Member");
	});

	test("collapses system messages into a single notice row (P-CH-10)", () => {
		const msg = {
			createdAt: new Date("2026-01-01T00:00:01.000Z"),
			id: "sys-1",
			metadata: meta({ direction: "system", senderDisplayName: "System" }),
			parts: [{ content: "Goal completed\n## Details", type: "text" }],
			role: "user",
		} as UIMessage;
		const html = renderRow(
			<TranscriptMessageRow
				active={false}
				grouped={false}
				markdown={false}
				message={msg}
				now={0}
			/>,
		);
		expect(html).toContain("System notice");
		expect(html).toContain("Goal completed");
	});

	test("renders reply lurk row when Tsukaima stayed out (P-CH-09)", () => {
		const msg = {
			createdAt: new Date("2026-01-01T00:00:01.000Z"),
			id: "m2",
			metadata: meta(),
			parts: [
				{ content: "passing chat", type: "text" },
				{
					activityType: TSUKAIMA_ACTIVITY.replyLurk,
					content: { reason: "between two people" },
					type: "activity",
				},
			],
			role: "user",
		} as UIMessage;
		const html = renderRow(
			<TranscriptMessageRow
				active={false}
				grouped={false}
				markdown={false}
				message={msg}
				now={0}
			/>,
		);
		expect(html).toContain("Tsukaima stayed out: between two people");
	});

	test("renders steer and interrupt controls only when onRequestMode is provided", () => {
		const msg = {
			createdAt: new Date("2026-01-01T00:00:02.000Z"),
			id: "a1",
			metadata: meta({ senderKind: "assistant", senderDisplayName: "" }),
			parts: [
				{
					activityType: TSUKAIMA_ACTIVITY.phase,
					content: { phase: "writing", settled: false, startedAtMs: 1_000 },
					type: "activity",
				},
			],
			role: "assistant",
		} as UIMessage;
		const withoutMode = renderRow(
			<TranscriptMessageRow active grouped={false} markdown={false} message={msg} now={5_000} />,
		);
		expect(withoutMode).not.toContain("Steer");
		expect(withoutMode).not.toContain("Interrupt");

		const withMode = renderRow(
			<TranscriptMessageRow
				active
				grouped={false}
				markdown
				message={msg}
				now={5_000}
				onRequestMode={() => {}}
			/>,
		);
		expect(withMode).toContain("Steer");
		expect(withMode).toContain("Interrupt");
	});

	test("wraps long unbroken URLs inside full-width text wrappers (C1)", () => {
		const longUrl = `https://example.invalid/${"a".repeat(220)}`;
		const msg = {
			createdAt: new Date("2026-01-01T00:00:01.000Z"),
			id: "m-url",
			metadata: meta(),
			parts: [{ content: longUrl, type: "text" }],
			role: "user",
		} as UIMessage;
		const html = renderRow(
			<TranscriptMessageRow
				active={false}
				grouped={false}
				markdown={false}
				message={msg}
				now={0}
			/>,
		);
		expect(html).toContain("w-full");
		expect(html).toContain("[overflow-wrap:anywhere]");
		expect(html).toContain(longUrl);
	});

	test("wraps long unbroken file chip names and lurk reasons in TranscriptMessageRow", () => {
		const longName = `report_${"x".repeat(120)}.json`;
		const longReason = `policy_gate_skip_${"y".repeat(120)}`;
		const msg = {
			createdAt: new Date("2026-01-01T00:00:01.000Z"),
			id: "m-chip-lurk",
			metadata: meta(),
			parts: [
				{
					activityType: TSUKAIMA_ACTIVITY.media,
					content: { fileName: longName, mediaKind: "file" },
					type: "activity",
				},
				{
					activityType: TSUKAIMA_ACTIVITY.replyLurk,
					content: { reason: longReason },
					type: "activity",
				},
			],
			role: "user",
		} as UIMessage;
		const html = renderRow(
			<TranscriptMessageRow
				active={false}
				grouped={false}
				markdown={false}
				message={msg}
				now={0}
			/>,
		);
		expect(html).toContain("max-w-full min-w-0");
		expect(html).toContain("wrap-anywhere");
		expect(html).toContain(longName);
		expect(html).toContain(longReason);
	});
});

describe("TranscriptLedger (C15)", () => {
	test("hides the bar for a turn with zero steps that did not fail", () => {
		const html = renderRow(<TranscriptLedger rounds={[]} working={false} stepCount={0} />);
		expect(html).toBe("");

		const lazyHtml = renderRow(
			<LazyTranscriptLedger
				sessionId="s1"
				segmentId="seg-0"
				roundCount={0}
				stepCount={0}
				segmentStatus="completed"
			/>,
		);
		expect(lazyHtml).toBe("");
	});

	test("uses singular '1 step done' in English", () => {
		const html = renderRow(
			<TranscriptLedger
				rounds={[
					{
						active: false,
						roundIndex: 0,
						texts: [],
						thinking: "",
						tools: [
							{
								argumentsText: "{}",
								id: "t1",
								isError: false,
								name: "read",
								output: "ok",
								state: "complete",
							},
						],
					},
				]}
				working={false}
				segmentStatus="completed"
				stepCount={1}
			/>,
		);
		expect(html).toContain("1 step done: read");
		expect(html).not.toContain("1 steps done");
	});

	test("never shows a check icon for a failed run", () => {
		const html = renderRow(
			<TranscriptLedger
				rounds={[]}
				working={false}
				segmentStatus="failed"
				failureDetail="upstream timeout"
			/>,
		);
		expect(html).toContain("Run failed: upstream timeout");
		expect(html).toContain("text-destructive");
		expect(html).not.toContain("text-success");
	});

	test("renders outcome and reason for interrupted, steered, suppressed, and phase-failed runs with zero steps (P-CH-11)", () => {
		const interruptedMsg = {
			createdAt: new Date("2026-01-01T00:00:02.000Z"),
			id: "segment:seg-int",
			metadata: meta({ senderKind: "assistant", senderDisplayName: "" }),
			parts: [
				{
					activityType: TSUKAIMA_ACTIVITY.segmentStatus,
					content: {
						roundCount: 0,
						runId: "run-int",
						segmentId: "seg-int",
						segmentIndex: 0,
						status: "interrupted",
						triggerKind: "initial",
					},
					type: "activity",
				},
			],
			role: "assistant",
		} as UIMessage;
		const interruptedHtml = renderRow(
			<TranscriptMessageRow
				active={false}
				grouped={false}
				markdown
				message={interruptedMsg}
				now={5_000}
			/>,
		);
		expect(interruptedHtml).toContain("Interrupted");

		const phaseFailMsg = {
			createdAt: new Date("2026-01-01T00:00:02.000Z"),
			id: "a-phase-fail",
			metadata: meta({ senderKind: "assistant", senderDisplayName: "" }),
			parts: [
				{
					activityType: TSUKAIMA_ACTIVITY.phase,
					content: {
						failure: "Model rate limit exceeded",
						phase: "thinking",
						settled: true,
						startedAtMs: 1_000,
					},
					type: "activity",
				},
			],
			role: "assistant",
		} as UIMessage;
		const phaseFailHtml = renderRow(
			<TranscriptMessageRow
				active={false}
				grouped={false}
				markdown
				message={phaseFailMsg}
				now={5_000}
			/>,
		);
		expect(phaseFailHtml).toContain("Run failed: Model rate limit exceeded");

		const lazyInterrupted = renderRow(
			<LazyTranscriptLedger
				sessionId="s1"
				segmentId="seg-int-lazy"
				roundCount={0}
				stepCount={0}
				segmentStatus="interrupted"
			/>,
		);
		expect(lazyInterrupted).toContain("Interrupted");
	});
});

describe("Transcript day dividers (W1)", () => {
	test("emits each day label once even around messages without a timestamp", () => {
		const rows = [
			{
				active: false,
				key: "m1",
				message: {
					createdAt: new Date("2026-05-01T08:00:00.000Z"),
					id: "m1",
					parts: [],
					role: "user",
				} as UIMessage,
			},
			{
				active: false,
				key: "m2",
				message: {
					id: "m2",
					parts: [],
					role: "assistant",
				} as UIMessage,
			},
			{
				active: false,
				key: "m3",
				message: {
					createdAt: new Date("2026-05-01T09:00:00.000Z"),
					id: "m3",
					parts: [],
					role: "user",
				} as UIMessage,
			},
			{
				active: false,
				key: "m4",
				message: {
					createdAt: new Date("2026-05-02T09:00:00.000Z"),
					id: "m4",
					parts: [],
					role: "user",
				} as UIMessage,
			},
		];
		const dividers = computeTranscriptDayDividers(rows);
		expect([...dividers]).toEqual([0, 3]);
	});
});

describe("Transcript active running segment (C14)", () => {
	test("renders a running ledger bar for a running segment row even without a live overlay", () => {
		const msg = {
			createdAt: new Date("2026-01-01T00:00:02.000Z"),
			id: "segment:seg-live",
			metadata: meta({ senderKind: "assistant", senderDisplayName: "" }),
			parts: [
				{
					activityType: TSUKAIMA_ACTIVITY.segmentStatus,
					content: {
						roundCount: 0,
						runId: "run-1",
						segmentId: "seg-live",
						segmentIndex: 0,
						status: "running",
						triggerKind: "initial",
					},
					type: "activity",
				},
			],
			role: "assistant",
		} as UIMessage;
		const html = renderRow(
			<TranscriptMessageRow active grouped={false} markdown={false} message={msg} now={5_000} />,
		);
		expect(html).toContain("bg-accent-soft");
		expect(html).toContain("Requesting model");
		expect(html).not.toContain("steps done");
	});

	test("W3 (P-CH-11): shows run failed reason after reload even when failed before any step", () => {
		const failedSegment = {
			durationMs: 120,
			endedAt: "2026-01-01T00:00:01.120Z",
			failureDetail: "Provider authentication expired",
			finalMessageId: null,
			id: "seg-fail-0",
			roundCount: 0,
			rounds: [],
			roundsLoaded: true,
			runId: "run-fail",
			segmentIndex: 0,
			seq: 1,
			startedAt: "2026-01-01T00:00:01.000Z",
			status: "failed" as const,
			stepCount: 0,
			triggerKind: "initial" as const,
			triggerMessageId: null,
		};
		const standaloneMapped = mapTimeline({ messages: [], runSegments: [failedSegment] });
		expect(standaloneMapped).toHaveLength(1);
		const standaloneHtml = renderRow(
			<TranscriptMessageRow
				active={false}
				grouped={false}
				markdown
				message={standaloneMapped[0]!}
				now={5_000}
			/>,
		);
		expect(standaloneHtml).toContain("Run failed: Provider authentication expired");
		expect(standaloneHtml).toContain("text-destructive");

		const mapped = mapTimeline({
			messages: [
				{
					contentText: "Sorry, something went wrong.",
					deliveryMode: "follow-up",
					deliveryStatus: "sent",
					direction: "outbound",
					durableEntryId: null,
					id: "m-fail-1",
					kind: "webui",
					occurredAt: "2026-01-01T00:00:02.000Z",
					parts: [{ text: "Sorry, something went wrong.", type: "text" }],
					platformMessageId: null,
					replyToMessageId: null,
					runId: "run-fail",
					segmentIndex: 0,
					seq: 1,
					senderDisplayName: "",
					senderExternalId: "tsukaima",
					senderKind: "assistant",
					triggerClassification: "direct",
				},
			],
			runSegments: [failedSegment],
		});
		const combinedHtml = mapped
			.map((msg) =>
				renderRow(
					<TranscriptMessageRow
						active={false}
						grouped={false}
						markdown
						message={msg}
						now={5_000}
					/>,
				),
			)
			.join("");
		expect(combinedHtml).toContain("Run failed: Provider authentication expired");
		expect(combinedHtml).toContain("text-destructive");
	});

	test("W6: renders failed tool step output inside a CodeBlock", () => {
		const html = renderRow(
			<TranscriptLedger
				defaultOpen
				rounds={[
					{
						active: false,
						roundIndex: 0,
						texts: [],
						thinking: "",
						tools: [
							{
								argumentsText: '{"cmd":"bun test"}',
								id: "t-err",
								isError: true,
								name: "run_command",
								output: "AssertionError: expected 1 to be 2",
								state: "error",
							},
						],
					},
				]}
				segmentStatus="completed"
				stepCount={1}
				working={false}
			/>,
		);
		expect(html).toContain("<pre");
		expect(html).toContain("AssertionError: expected 1 to be 2");
	});

	test("renders modelId rather than [object Object] for round thinking step (item 3)", () => {
		const html = renderRow(
			<TranscriptLedger
				defaultOpen
				rounds={[
					{
						active: false,
						durationMs: 2_400,
						model: { modelId: "coding-model", providerId: "synth" },
						roundIndex: 0,
						texts: [],
						thinking: "Checking constraints",
						tools: [],
					},
				]}
				segmentStatus="completed"
				stepCount={1}
				working={false}
			/>,
		);
		expect(html).toContain("Thinking · coding-model");
		expect(html).toContain("Checking constraints");
		expect(html).not.toContain("[object Object]");
	});

	test("renders thinking content, tool arg preview, and expandable input/output in standard density", () => {
		const html = renderRow(
			<TranscriptLedger
				defaultOpen
				rounds={[
					{
						active: false,
						roundIndex: 0,
						texts: [],
						thinking: "Plan step A then B",
						tools: [
							{
								argumentsText: '{"path":"README.md"}',
								id: "t-read",
								isError: false,
								name: "read_file",
								output: "file contents here",
								state: "complete",
							},
						],
					},
				]}
				segmentStatus="completed"
				stepCount={1}
				working={false}
			/>,
		);
		expect(html).toContain("Plan step A then B");
		expect(html).toContain("read_file · README.md");
		expect(html).toContain("Input / Output");
		expect(html).toContain("1 step done: read_file · README.md");
		expect(html).not.toContain("2 steps done");
	});

	test("maps underscore tool_calls phase label and renders thinking-only lazy ledgers", () => {
		const runningHtml = renderRow(
			<TranscriptLedger rounds={[]} working phase="tool_calls" stepCount={1} />,
		);
		expect(runningHtml).toContain("Preparing tool call, step 1");

		const thinkingOnlyHtml = renderRow(
			<LazyTranscriptLedger
				sessionId="s1"
				segmentId="seg-think-only"
				hasThinking
				roundCount={1}
				stepCount={0}
				segmentStatus="completed"
			/>,
		);
		expect(thinkingOnlyHtml).toContain("Thinking");
	});
});

describe("transcript-parse helpers (moved from message-list.test.tsx)", () => {
	test("folds the standalone phase activity into the active live assistant row", () => {
		const user = {
			createdAt: new Date("2026-01-01T00:00:01.000Z"),
			id: "u1",
			metadata: meta(),
			parts: [{ content: "hello", type: "text" }],
			role: "user",
		} as UIMessage;
		const assistant = {
			createdAt: new Date("2026-01-01T00:00:02.000Z"),
			id: "live:seg-1",
			metadata: meta({ senderKind: "assistant", senderDisplayName: "" }),
			parts: [
				{ activityType: TSUKAIMA_ACTIVITY.answer, content: {}, type: "activity" },
				{ content: "streaming answer", type: "text" },
			],
			role: "assistant",
		} as UIMessage;
		const phase = {
			createdAt: new Date("2026-01-01T00:00:02.000Z"),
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
		const { rows, phase: folded } = buildDisplayRows(
			[user, assistant, phase],
			"session-1",
			true,
			false,
		);
		expect(rows).toHaveLength(2);
		expect(rows.some((row) => row.message.id === "activity:session-1:phase")).toBe(false);
		expect(folded).toMatchObject({ phase: "thinking", settled: false });
		expect(rows[1]?.active).toBe(true);
		expect(sameSender(user, assistant)).toBe(false);
	});

	test("splits trailing live text as answer without an explicit answer marker", () => {
		const assistant = {
			createdAt: new Date("2026-01-01T00:00:02.000Z"),
			id: "live:seg-stream",
			metadata: meta({ senderKind: "assistant", senderDisplayName: "" }),
			parts: [
				{ content: "thinking step", type: "thinking" },
				{ content: "Live streamed reply", type: "text" },
			],
			role: "assistant",
		} as UIMessage;
		const parsed = parseAssistant(assistant);
		expect(parsed.process[0]?.thinking).toBe("thinking step");
		expect(parsed.answerText).toBe("Live streamed reply");
	});
});
