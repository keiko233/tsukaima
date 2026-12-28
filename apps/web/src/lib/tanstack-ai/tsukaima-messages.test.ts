import { describe, expect, test } from "bun:test";
import type { ViewPart } from "@tanstack/ai-harness/view";
import type { MessageSummary, RunRound, RunSegmentSummary } from "@tsukaima/contracts";
import type { HarnessLiveTurn } from "../use-harness-session";
import {
	deliveredTextsFor,
	mapHarnessLiveTurn,
	mapMessageSummary,
	mapRoundParts,
	mapSegment,
	mapTimeline,
	stripDeliveredPreview,
	TSUKAIMA_ACTIVITY,
} from "./tsukaima-messages";

function message(id: string, seq: number, overrides: Partial<MessageSummary> = {}): MessageSummary {
	return {
		contentText: id,
		direction: "inbound",
		deliveryMode: null,
		deliveryStatus: "sent",
		durableEntryId: null,
		id,
		kind: "webui",
		occurredAt: `2026-01-01T00:00:0${Math.min(seq, 9)}.000Z`,
		parts: [{ text: id, type: "text" }],
		platformMessageId: null,
		replyToMessageId: null,
		runId: null,
		segmentIndex: null,
		seq,
		senderDisplayName: "Tester",
		senderExternalId: "tester",
		senderKind: "human",
		triggerClassification: "direct",
		...overrides,
	};
}

const round = (roundIndex: number, overrides: Partial<RunRound> = {}): RunRound => ({
	roundIndex,
	stopReason: "stop",
	toolCalls: [],
	...overrides,
});

function segment(
	id: string,
	seq: number,
	overrides: Partial<RunSegmentSummary> = {},
): RunSegmentSummary {
	return {
		durationMs: 1_200,
		endedAt: "2026-01-01T00:00:02.000Z",
		failureDetail: null,
		finalMessageId: null,
		id,
		rounds: [round(0, { thinking: `${id} thought` })],
		runId: "run-1",
		segmentIndex: 0,
		seq,
		startedAt: "2026-01-01T00:00:00.000Z",
		status: "completed",
		triggerKind: "initial",
		triggerMessageId: null,
		...overrides,
	};
}

function turn(overrides: Partial<HarnessLiveTurn> = {}): HarnessLiveTurn {
	return {
		activities: [],
		connection: "open",
		parts: [],
		queuedTurns: 0,
		startedAtMs: Date.parse("2026-01-01T00:00:00.000Z"),
		status: "running",
		threadId: "thread-1",
		waitingInputs: [],
		...overrides,
	};
}

function partsOf<T extends { type: string }, K extends T["type"]>(
	messageValue: { parts: readonly T[] },
	type: K,
): Array<Extract<T, { type: K }>> {
	return messageValue.parts.filter((part): part is Extract<T, { type: K }> => part.type === type);
}

function activityTypesOf(messageValue: { parts: readonly { type: string }[] }): string[] {
	return messageValue.parts
		.filter((part) => part.type === "activity")
		.map((part) => (part as unknown as { activityType: string }).activityType);
}

describe("stripDeliveredPreview", () => {
	test("removes a whole delivered line and its leading whitespace", () => {
		expect(stripDeliveredPreview("Narration\n\nFinal answer", ["Narration"])).toBe("Final answer");
	});

	test("keeps a prefix that is only part of a word", () => {
		expect(stripDeliveredPreview("Narration continues", ["Narr"])).toBe("Narration continues");
	});

	test("removes every delivered line before the preview", () => {
		expect(stripDeliveredPreview("one\ntwo\nthree", ["one", "two"])).toBe("three");
	});

	test("clears the preview when it is exactly the delivered text", () => {
		expect(stripDeliveredPreview("done", ["done"])).toBe("");
	});
});

describe("mapMessageSummary", () => {
	test("emits canonical text parts, timestamps, and Tsukaima metadata", () => {
		const mapped = mapMessageSummary(message("m1", 3, { senderKind: "human" }));
		expect(mapped.id).toBe("m1");
		expect(mapped.role).toBe("user");
		expect(mapped.createdAt?.toISOString()).toBe("2026-01-01T00:00:03.000Z");
		expect(mapped.parts).toEqual([{ content: "m1", type: "text" }]);
		expect(mapped.metadata?.tsukaima).toMatchObject({
			messageId: "m1",
			seq: 3,
			senderDisplayName: "Tester",
			senderExternalId: "tester",
			senderKind: "human",
		});
	});

	test("carries the sender identity so the transcript can group rows", () => {
		const mapped = mapMessageSummary(
			message("m1", 3, {
				senderDisplayName: "Synthetic Person",
				senderExternalId: "external-1",
			}),
		);
		expect(mapped.metadata?.tsukaima).toMatchObject({
			senderDisplayName: "Synthetic Person",
			senderExternalId: "external-1",
		});
		const anonymous = mapMessageSummary(
			message("m2", 4, { senderDisplayName: "", senderExternalId: null }),
		);
		expect(anonymous.metadata?.tsukaima).toMatchObject({
			senderDisplayName: "",
			senderExternalId: null,
		});
	});

	test("keeps assistant rows in the assistant role", () => {
		const mapped = mapMessageSummary(message("a1", 4, { senderKind: "assistant" }));
		expect(mapped.role).toBe("assistant");
	});

	test("maps media to a typed activity part", () => {
		const mapped = mapMessageSummary(
			message("m2", 2, {
				contentText: "",
				parts: [{ mediaId: "media-1", type: "image" }],
			}),
		);
		const activity = mapped.parts.find(
			(part) => part.type === "activity" && part.activityType === TSUKAIMA_ACTIVITY.media,
		);
		expect(activity).toMatchObject({
			activityType: TSUKAIMA_ACTIVITY.media,
			content: { mediaId: "media-1", mediaKind: "image" },
			type: "activity",
		});
	});

	test("adds reply, delivery, and lurk activity metadata", () => {
		const mapped = mapMessageSummary(
			message("m3", 5, {
				contentText: "",
				deliveryMode: "steer",
				direction: "outbound",
				kind: "reply-lurk",
				replyDecision: { cooldownMs: 0, reason: "ambient" },
				replyTo: { contentText: "earlier" },
			}),
		);
		const types = activityTypesOf(mapped);
		expect(types).toContain(TSUKAIMA_ACTIVITY.replyTo);
		expect(types).toContain(TSUKAIMA_ACTIVITY.replyDecision);
		expect(types).toContain(TSUKAIMA_ACTIVITY.deliveryMode);
		expect(types).toContain(TSUKAIMA_ACTIVITY.deliveryStatus);
		expect(types).toContain(TSUKAIMA_ACTIVITY.replyLurk);
	});

	test("puts a segment's rounds before the final answer", () => {
		const mapped = mapMessageSummary(
			message("a2", 6, {
				contentText: "final",
				parts: [{ text: "final", type: "text" }],
				senderKind: "assistant",
			}),
			segment("seg-1", 2, {
				rounds: [round(0, { intermediateText: "pre", thinking: "why" })],
			}),
		);
		expect(mapped.parts[0]).toMatchObject({ activityType: TSUKAIMA_ACTIVITY.round });
		expect(mapped.parts[1]).toEqual({ content: "why", type: "thinking" });
		expect(mapped.parts[2]).toEqual({ content: "pre", type: "text" });
		expect(mapped.parts.at(-1)).toEqual({ content: "final", type: "text" });
	});

	test("marks the assistant answer so the process stays in a disclosure", () => {
		const mapped = mapMessageSummary(
			message("a3", 7, {
				contentText: "final",
				parts: [{ text: "final", type: "text" }],
				senderKind: "assistant",
			}),
			segment("seg-2", 3, { rounds: [round(0, { thinking: "why" })] }),
		);
		const answerIndex = mapped.parts.findIndex(
			(part) => part.type === "activity" && part.activityType === TSUKAIMA_ACTIVITY.answer,
		);
		expect(answerIndex).toBeGreaterThan(0);
		expect(mapped.parts[answerIndex + 1]).toEqual({ content: "final", type: "text" });
	});
});

describe("mapRoundParts", () => {
	test("pairs a tool call with its result and parses JSON input", () => {
		const parts = mapRoundParts(
			round(1, {
				stopReason: "toolUse",
				thinking: "need a tool",
				toolCalls: [
					{
						argumentsText: '{"path":"README.md"}',
						callId: "call-1",
						isError: false,
						output: "contents",
						status: "done",
						toolName: "read",
					},
				],
			}),
			"seg-1",
		);
		expect(parts[0]).toMatchObject({
			activityType: TSUKAIMA_ACTIVITY.round,
			content: { roundIndex: 1, stopReason: "toolUse" },
		});
		expect(parts[1]).toEqual({ content: "need a tool", type: "thinking" });
		expect(parts[2]).toEqual({
			arguments: '{"path":"README.md"}',
			id: "call-1",
			input: { path: "README.md" },
			name: "read",
			output: "contents",
			state: "complete",
			type: "tool-call",
		});
		expect(parts[3]).toEqual({
			content: "contents",
			name: "read",
			state: "complete",
			toolCallId: "call-1",
			type: "tool-result",
		});
	});

	test("mints a deterministic id when a durable call has no callId", () => {
		const parts = mapRoundParts(
			round(0, {
				toolCalls: [
					{
						argumentsText: "{}",
						isError: true,
						output: "boom",
						toolName: "write",
					},
				],
			}),
			"seg-9",
		);
		expect(parts[1]).toMatchObject({
			id: "seg-9:round-0:tool-0:write",
			state: "error",
		});
		expect(parts[2]).toMatchObject({ error: "boom", state: "error" });
	});
});

describe("mapHarnessLiveTurn", () => {
	test("puts the phase first, strips delivered text, and keeps the answer last", () => {
		const mapped = mapHarnessLiveTurn(
			turn({
				parts: [
					{ text: "hmm", type: "reasoning" },
					{ text: "Narration\n\nFinal", type: "text" },
				],
			}),
			["Narration"],
		);
		expect(mapped.id).toBe("live:thread-1");
		expect(mapped.parts[0]).toMatchObject({
			activityType: TSUKAIMA_ACTIVITY.phase,
			content: { phase: "writing", settled: false, status: "running" },
		});
		expect(mapped.parts.at(-2)).toMatchObject({ activityType: TSUKAIMA_ACTIVITY.answer });
		expect(mapped.parts.at(-1)).toEqual({ content: "Final", type: "text" });
		expect(partsOf(mapped, "thinking")).toEqual([{ content: "hmm", type: "thinking" }]);
	});

	test("maps a failed tool call to an error call and result", () => {
		const mapped = mapHarnessLiveTurn(
			turn({
				parts: [
					{
						args: { path: "README.md" },
						argsText: '{"path":"README.md"}',
						id: "call-1",
						name: "read",
						result: { detail: "missing" },
						status: "failed",
						type: "tool-call",
					},
				],
			}),
		);
		// A failed call is no longer active, so the phase falls back to the trailing body.
		expect(mapped.parts[0]).toMatchObject({ content: { phase: "queued" } });
		expect(partsOf(mapped, "tool-call")).toEqual([
			{
				arguments: '{"path":"README.md"}',
				id: "call-1",
				input: { path: "README.md" },
				name: "read",
				output: '{\n  "detail": "missing"\n}',
				state: "error",
				type: "tool-call",
			},
		]);
		expect(partsOf(mapped, "tool-result")[0]).toMatchObject({
			error: '{\n  "detail": "missing"\n}',
			state: "error",
			toolCallId: "call-1",
		});
	});

	test("keeps intermediate text as a process part before the answer", () => {
		const mapped = mapHarnessLiveTurn(
			turn({
				parts: [
					{ text: "checking", type: "text" },
					{ text: "final", type: "text" },
				],
			}),
		);
		expect(partsOf(mapped, "text")).toEqual([
			{ content: "checking", type: "text" },
			{ content: "final", type: "text" },
		]);
		expect(mapped.parts.at(-2)).toMatchObject({ activityType: TSUKAIMA_ACTIVITY.answer });
	});

	test("maps an agent part to a subagent activity without media closures", () => {
		const media: ViewPart = {
			id: "media-1",
			kind: "image",
			load: async () => new Uint8Array(),
			mimeType: "image/png",
			name: "shot.png",
			size: 1,
			type: "media",
		};
		const mapped = mapHarnessLiveTurn(
			turn({
				parts: [
					{
						id: "agent-1",
						name: "researcher",
						parts: [
							{ text: "looking", type: "reasoning" },
							{ text: "found it", type: "text" },
							media,
						],
						status: "done",
						type: "agent",
					},
				],
			}),
		);
		const subagent = mapped.parts.find(
			(part) => part.type === "activity" && part.activityType === TSUKAIMA_ACTIVITY.subagent,
		);
		expect(subagent).toMatchObject({
			content: {
				id: "agent-1",
				name: "researcher",
				parts: [
					{ text: "looking", type: "reasoning" },
					{ text: "found it", type: "text" },
				],
				status: "done",
			},
		});
		expect(JSON.stringify(mapped)).not.toContain("media-1");
	});

	test("settles the phase and records a failure when the turn errored", () => {
		const mapped = mapHarnessLiveTurn(
			turn({ error: "model exploded", parts: [{ text: "partial", type: "text" }] }),
		);
		expect(mapped.parts[0]).toMatchObject({
			content: { failure: "model exploded", settled: true, status: "failed" },
		});
		expect(mapped.parts.at(-1)).toEqual({ content: "partial", type: "text" });
	});

	test("drops a trailing text that was already delivered", () => {
		const mapped = mapHarnessLiveTurn(turn({ parts: [{ text: "already sent", type: "text" }] }), [
			"already sent",
		]);
		expect(partsOf(mapped, "text")).toEqual([]);
		expect(activityTypesOf(mapped)).not.toContain(TSUKAIMA_ACTIVITY.answer);
	});

	test("splits live parts into per-round activities across tool calls", () => {
		const mapped = mapHarnessLiveTurn(
			turn({
				parts: [
					{ text: "think-1", type: "reasoning" },
					{
						args: { command: "ls" },
						argsText: '{"command":"ls"}',
						id: "call-1",
						name: "bash",
						result: "ok",
						status: "done",
						type: "tool-call",
					},
					{ text: "think-2", type: "reasoning" },
					{
						args: { command: "pwd" },
						argsText: '{"command":"pwd"}',
						id: "call-2",
						name: "bash",
						status: "running",
						type: "tool-call",
					},
				],
			}),
		);
		const rounds = mapped.parts.filter(
			(part) => part.type === "activity" && part.activityType === TSUKAIMA_ACTIVITY.round,
		);
		expect(rounds).toHaveLength(2);
		expect(rounds[0]).toMatchObject({ content: { roundIndex: 0 } });
		expect((rounds[0] as { content: { active?: boolean } }).content.active).toBeUndefined();
		expect(rounds[1]).toMatchObject({ content: { active: true, roundIndex: 1 } });
	});
});

describe("mapSegment", () => {
	test("carries the segment status and its rounds", () => {
		const mapped = mapSegment(segment("seg-2", 7, { failureDetail: "upstream", status: "failed" }));
		expect(mapped.id).toBe("segment:seg-2");
		expect(mapped.role).toBe("assistant");
		expect(mapped.parts[0]).toMatchObject({
			activityType: TSUKAIMA_ACTIVITY.segmentStatus,
			content: { failureDetail: "upstream", status: "failed" },
		});
	});
});

describe("deliveredTextsFor", () => {
	test("matches assistant rows that arrived after the turn started", () => {
		const texts = deliveredTextsFor(
			[
				message("old", 1, {
					contentText: "before",
					occurredAt: "2025-12-31T23:59:59.000Z",
					senderKind: "assistant",
				}),
				message("new", 2, {
					contentText: "after",
					occurredAt: "2026-01-01T00:00:01.000Z",
					senderKind: "assistant",
				}),
				message("user", 3, {
					contentText: "user text",
					occurredAt: "2026-01-01T00:00:01.500Z",
				}),
			],
			turn({ startedAtMs: Date.parse("2026-01-01T00:00:00.000Z") }),
		);
		expect(texts).toEqual(["after"]);
	});

	test("returns nothing without a live turn", () => {
		expect(deliveredTextsFor([message("a1", 1, { senderKind: "assistant" })], undefined)).toEqual(
			[],
		);
	});
});

describe("mapTimeline ordering", () => {
	// A steer freezes the first segment at seq 1, the steer message lands at seq 2, and the
	// continuation segment runs at seq 3. The mapper must not fold the steer into the first
	// assistant bubble.
	test("keeps a steer message strictly between frozen and continuation segments", () => {
		const messages = [
			message("user-1", 1, { contentText: "start" }),
			message("steer-1", 2, {
				contentText: "actually, do this",
				deliveryMode: "steer",
			}),
		];
		const segments = [
			segment("seg-a", 1, {
				rounds: [round(0, { intermediateText: "working on start" })],
				status: "steered",
			}),
			segment("seg-b", 3, {
				rounds: [round(0, { thinking: "new direction" })],
				segmentIndex: 1,
			}),
		];
		const mapped = mapTimeline({ messages, runSegments: segments });
		expect(mapped.map((item) => item.id)).toEqual([
			"user-1",
			"segment:seg-a",
			"steer-1",
			"segment:seg-b",
		]);
	});

	test("overlays a live turn on its persisted running segment without a second bubble", () => {
		const messages = [message("user-1", 1)];
		const segments = [
			segment("seg-a", 1, {
				rounds: [],
				status: "running",
			}),
		];
		const mapped = mapTimeline({
			liveTurn: turn({ parts: [{ text: "streaming", type: "text" }] }),
			messages,
			runSegments: segments,
		});
		expect(mapped.map((item) => item.id)).toEqual(["user-1", "live:thread-1"]);
		expect(mapped[1]?.parts.at(-1)).toEqual({ content: "streaming", type: "text" });
	});

	test("anchors a live turn with no segment at the end", () => {
		const mapped = mapTimeline({
			liveTurn: turn({
				parts: [{ text: "fresh", type: "text" }],
				startedAtMs: Date.parse("2026-01-01T00:00:05.000Z"),
			}),
			messages: [message("user-1", 4)],
			runSegments: [],
		});
		expect(mapped.map((item) => item.id)).toEqual(["user-1", "live:thread-1"]);
	});

	test("hoists a multi-message reply's ledger onto its first assistant bubble (C2)", () => {
		const messages = [
			message("user-1", 1, { contentText: "question" }),
			message("reply-1", 2, {
				contentText: "first line",
				direction: "outbound",
				runId: "run-multi",
				segmentIndex: 0,
				senderKind: "assistant",
			}),
			message("reply-2", 3, {
				contentText: "second line",
				direction: "outbound",
				runId: "run-multi",
				segmentIndex: 0,
				senderKind: "assistant",
			}),
			message("reply-3", 4, {
				contentText: "third line",
				direction: "outbound",
				runId: "run-multi",
				segmentIndex: 0,
				senderKind: "assistant",
			}),
		];
		const segments = [
			segment("seg-multi", 5, {
				finalMessageId: "reply-3",
				rounds: [round(0, { thinking: "planning reply" })],
				runId: "run-multi",
				segmentIndex: 0,
				status: "completed",
			}),
		];
		const mapped = mapTimeline({ messages, runSegments: segments });
		expect(mapped.map((item) => item.id)).toEqual(["user-1", "reply-1", "reply-2", "reply-3"]);
		expect(activityTypesOf(mapped[1]!)).toContain(TSUKAIMA_ACTIVITY.round);
		expect(activityTypesOf(mapped[2]!)).not.toContain(TSUKAIMA_ACTIVITY.round);
		expect(activityTypesOf(mapped[3]!)).not.toContain(TSUKAIMA_ACTIVITY.round);
	});

	test("hoists a standalone completed segment sitting between reply lines onto the first line (C2)", () => {
		const messages = [
			message("reply-1", 1, {
				contentText: "line 1",
				direction: "outbound",
				runId: "run-stand",
				segmentIndex: 0,
				senderKind: "assistant",
			}),
			message("reply-2", 3, {
				contentText: "line 2",
				direction: "outbound",
				runId: "run-stand",
				segmentIndex: 0,
				senderKind: "assistant",
			}),
		];
		const segments = [
			segment("seg-stand", 2, {
				finalMessageId: null,
				rounds: [round(0, { thinking: "work" })],
				runId: "run-stand",
				segmentIndex: 0,
				status: "completed",
			}),
		];
		const mapped = mapTimeline({ messages, runSegments: segments });
		expect(mapped.map((item) => item.id)).toEqual(["reply-1", "reply-2"]);
		expect(activityTypesOf(mapped[0]!)).toContain(TSUKAIMA_ACTIVITY.round);
		expect(activityTypesOf(mapped[1]!)).not.toContain(TSUKAIMA_ACTIVITY.round);
	});

	test("trims prior closed-segment tool calls from a continuation live segment overlay", () => {
		const messages = [
			message("user-1", 1),
			message("video-1", 3, {
				contentText: "[video]",
				direction: "outbound",
				runId: "run-split",
				segmentIndex: 0,
				senderKind: "assistant",
			}),
		];
		const segments = [
			segment("seg-0", 2, {
				finalMessageId: "video-1",
				rounds: [],
				roundCount: 2,
				roundsLoaded: false,
				runId: "run-split",
				segmentIndex: 0,
				status: "completed",
				stepCount: 2,
			}),
			segment("seg-1", 4, {
				endedAt: null,
				rounds: [],
				runId: "run-split",
				segmentIndex: 1,
				startedAt: "2026-01-01T00:03:20.000Z",
				status: "running",
			}),
		];
		const mapped = mapTimeline({
			liveTurn: turn({
				parts: [
					{
						args: {},
						argsText: "{}",
						id: "call-1",
						name: "tool_a",
						result: "ok",
						status: "done",
						type: "tool-call",
					},
					{
						args: {},
						argsText: "{}",
						id: "call-2",
						name: "send_video",
						result: "ok",
						status: "done",
						type: "tool-call",
					},
					{ text: "post-video thought", type: "reasoning" },
					{
						args: {},
						argsText: "{}",
						id: "call-3",
						name: "verify",
						status: "running",
						type: "tool-call",
					},
				],
				startedAtMs: Date.parse("2026-01-01T00:00:00.000Z"),
			}),
			messages,
			runSegments: segments,
		});
		const liveMsg = mapped.find((item) => item.id === "live:thread-1");
		expect(liveMsg).toBeDefined();
		expect(partsOf(liveMsg!, "tool-call").map((part) => part.id)).toEqual(["call-3"]);
		expect(partsOf(liveMsg!, "thinking")).toEqual([
			{ content: "post-video thought", type: "thinking" },
		]);
		expect(liveMsg?.createdAt?.toISOString()).toBe("2026-01-01T00:03:20.000Z");
	});

	test("keeps thinking-only lazy segment headers expandable via segmentRef", () => {
		const mapped = mapMessageSummary(
			message("a-think", 4, { contentText: "answer", senderKind: "assistant" }),
			segment("seg-think", 3, {
				hasThinking: true,
				roundCount: 1,
				rounds: [],
				roundsLoaded: false,
				stepCount: 0,
			}),
		);
		const ref = mapped.parts.find(
			(part) => part.type === "activity" && part.activityType === TSUKAIMA_ACTIVITY.segmentRef,
		);
		expect(ref).toMatchObject({
			content: { hasThinking: true, segmentId: "seg-think", stepCount: 0 },
		});
	});
});
