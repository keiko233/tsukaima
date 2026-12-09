import { describe, expect, test } from "bun:test";
import type {
	LiveRunState,
	MessageSummary,
	RunRound,
	RunSegmentSummary,
} from "@tsukaima/contracts";
import {
	deliveredTextsFor,
	mapLiveRun,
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

function live(overrides: Partial<LiveRunState> = {}): LiveRunState {
	return {
		failure: undefined,
		partialText: undefined,
		sessionId: "session-1",
		settled: false,
		startedAtMs: Date.parse("2026-01-01T00:00:00.000Z"),
		tools: [],
		turns: 0,
		...overrides,
	};
}

function partsOf<T extends { type: string }, K extends T["type"]>(
	messageValue: { parts: readonly T[] },
	type: K,
): Array<Extract<T, { type: K }>> {
	return messageValue.parts.filter((part): part is Extract<T, { type: K }> => part.type === type);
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
		const types = partsOf(mapped, "activity").map(
			(part) => (part as { activityType: string }).activityType,
		);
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

describe("mapLiveRun", () => {
	test("puts the phase first, strips delivered text, and keeps the answer last", () => {
		const mapped = mapLiveRun(
			live({
				partialText: "Narration\n\nFinal",
				partialThinking: "hmm",
				phase: "writing",
				runId: "run-1",
				segmentId: "seg-1",
			}),
			["Narration"],
		);
		expect(mapped.parts[0]).toMatchObject({
			activityType: TSUKAIMA_ACTIVITY.phase,
			content: { phase: "writing", settled: false },
		});
		expect(mapped.parts.at(-1)).toEqual({ content: "Final", type: "text" });
		expect(partsOf(mapped, "thinking")).toEqual([{ content: "hmm", type: "thinking" }]);
	});

	test("maps closed rounds and marks the active round", () => {
		const mapped = mapLiveRun(
			live({
				model: { modelId: "model-1", providerId: "provider-1" },
				partialText: "working",
				rounds: [
					round(0, {
						intermediateText: "first",
						stopReason: "toolUse",
						toolCalls: [
							{
								argumentsText: "{}",
								callId: "call-1",
								isError: false,
								output: "ok",
								status: "done",
								toolName: "search",
							},
						],
					}),
				],
				tools: [],
			}),
		);
		const rounds = partsOf(mapped, "activity").filter(
			(part) => (part as { activityType: string }).activityType === TSUKAIMA_ACTIVITY.round,
		);
		expect(rounds).toHaveLength(2);
		expect(rounds[1]).toMatchObject({ content: { active: true, roundIndex: 1 } });
		expect(partsOf(mapped, "tool-call")).toHaveLength(1);
		expect(mapped.parts.at(-1)).toEqual({ content: "working", type: "text" });
	});

	test("uses legacy steps when rounds are absent and hides the duplicate final text", () => {
		const mapped = mapLiveRun(
			live({
				partialText: "final",
				steps: [
					{ kind: "thinking", text: "legacy thought" },
					{ kind: "text", text: "preamble" },
					{ kind: "text", text: "final" },
				],
			}),
		);
		expect(partsOf(mapped, "thinking")).toEqual([{ content: "legacy thought", type: "thinking" }]);
		expect(partsOf(mapped, "text")).toEqual([
			{ content: "preamble", type: "text" },
			{ content: "final", type: "text" },
		]);
	});

	test("marks the live answer so process renders above it", () => {
		const mapped = mapLiveRun(live({ partialText: "streaming" }));
		expect(mapped.parts.at(-2)).toMatchObject({
			activityType: TSUKAIMA_ACTIVITY.answer,
		});
		expect(mapped.parts.at(-1)).toEqual({ content: "streaming", type: "text" });
	});

	test("emits a streaming draft tool call", () => {
		const mapped = mapLiveRun(
			live({ draftTools: [{ argumentsText: '{"q":', callId: "call-2", toolName: "search" }] }),
		);
		expect(partsOf(mapped, "tool-call")).toEqual([
			{
				arguments: '{"q":',
				id: "call-2",
				name: "search",
				state: "input-streaming",
				type: "tool-call",
			},
		]);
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
	test("matches assistant rows by run and segment", () => {
		const texts = deliveredTextsFor(
			[
				message("a1", 1, {
					contentText: "same segment",
					runId: "run-1",
					segmentIndex: 0,
					senderKind: "assistant",
				}),
				message("a2", 2, {
					contentText: "other segment",
					runId: "run-1",
					segmentIndex: 1,
					senderKind: "assistant",
				}),
				message("u1", 3, { contentText: "user text", runId: "run-1" }),
			],
			live({ runId: "run-1", segmentIndex: 0 }),
		);
		expect(texts).toEqual(["same segment"]);
	});

	test("falls back to the run start time when the message has no run id", () => {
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
			],
			live({ startedAtMs: Date.parse("2026-01-01T00:00:00.000Z") }),
		);
		expect(texts).toEqual(["after"]);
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

	test("overlays a live run on its persisted segment without a second bubble", () => {
		const messages = [message("user-1", 1)];
		const segments = [
			segment("seg-a", 1, {
				rounds: [],
				status: "running",
			}),
		];
		const mapped = mapTimeline({
			liveRun: live({
				partialText: "streaming",
				runId: "run-1",
				segmentId: "seg-a",
				segmentIndex: 0,
				seq: 1,
			}),
			messages,
			runSegments: segments,
		});
		expect(mapped.map((item) => item.id)).toEqual(["user-1", "live:seg-a"]);
		expect(mapped[1]?.parts.at(-1)).toEqual({ content: "streaming", type: "text" });
	});

	test("anchors a live run with no segment at its own seq", () => {
		const mapped = mapTimeline({
			liveRun: live({
				partialText: "fresh",
				runId: "run-2",
				seq: 5,
				startedAtMs: Date.parse("2026-01-01T00:00:05.000Z"),
			}),
			messages: [message("user-1", 4)],
			runSegments: [],
		});
		expect(mapped.map((item) => item.id)).toEqual(["user-1", "live:run-2"]);
	});
});
