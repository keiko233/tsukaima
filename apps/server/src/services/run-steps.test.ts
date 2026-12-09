import { describe, expect, test } from "bun:test";
import type { RunRound } from "@tsukaima/contracts";
import {
	collectRunSteps,
	reconcileRoundsWithEntries,
	roundsFromEntries,
	roundsNeedReconciliation,
	runStepsFromEntries,
	type StepEntry,
} from "./run-steps";

const assistant = (
	id: string,
	content: readonly unknown[],
	options: {
		durationMs?: number;
		model?: string;
		provider?: string;
		stopReason?: string;
	} = {},
): StepEntry => ({
	id,
	kind: "pi.assistant",
	model: [
		{
			content,
			...(options.durationMs === undefined ? {} : { durationMs: options.durationMs }),
			...(options.model === undefined ? {} : { model: options.model }),
			...(options.provider === undefined ? {} : { provider: options.provider }),
			role: "assistant",
			...(options.stopReason === undefined ? {} : { stopReason: options.stopReason }),
		},
	],
});

const toolResult = (
	id: string,
	toolCallId: string,
	text: string,
	options: { durationMs?: number; isError?: boolean; toolName?: string } = {},
): StepEntry => ({
	id,
	kind: "pi.tool-result",
	model: [
		{
			content: text.length === 0 ? [] : [{ text, type: "text" }],
			...(options.durationMs === undefined ? {} : { durationMs: options.durationMs }),
			isError: options.isError ?? false,
			role: "toolResult",
			toolCallId,
			toolName: options.toolName ?? "web_search",
		},
	],
});

const userTurn = (id: string): StepEntry => ({
	id,
	kind: "tsukaima.activityWindow",
	model: [{ content: "hi", role: "user" }],
});

const text = (value: string) => ({ text: value, type: "text" });
const thinking = (value: string) => ({ thinking: value, type: "thinking" });
const call = (id: string, name: string, args: unknown = {}) => ({
	arguments: args,
	id,
	name,
	type: "toolCall",
});

describe("run steps from durable entries", () => {
	// The live `pi.live` document is cleared when a run settles, so this is the only source a
	// transcript can use to keep showing what the agent did.
	test("keeps reasoning, tool calls, and the answer in transcript order", () => {
		const entries: StepEntry[] = [
			userTurn("1"),
			assistant("2", [thinking("Let me look this up."), call("c1", "web_search", { q: "x" })]),
			toolResult("3", "c1", "search hit"),
			assistant("4", [text("Here is the answer.")]),
		];
		const steps = runStepsFromEntries(entries, "4");
		expect(steps).toEqual([
			{ kind: "thinking", text: "Let me look this up." },
			{
				argumentsText: '{"q":"x"}',
				isError: false,
				kind: "tool",
				output: "search hit",
				toolName: "web_search",
			},
			{ kind: "text", text: "Here is the answer." },
		]);
	});

	// A tool row must be one row: the call and its result are the same step to a reader.
	test("pairs a tool result with the call it answers", () => {
		const entries: StepEntry[] = [
			userTurn("1"),
			assistant("2", [call("c1", "read_file", { path: "/tmp/a" })]),
			toolResult("3", "c1", "file contents"),
			assistant("4", [text("done")]),
		];
		const steps = runStepsFromEntries(entries, "4");
		const tools = steps.filter((step) => step.kind === "tool");
		expect(tools).toHaveLength(1);
		expect(tools[0]).toMatchObject({ output: "file contents", toolName: "read_file" });
	});

	test("marks a failing tool and keeps its error text", () => {
		const entries: StepEntry[] = [
			userTurn("1"),
			assistant("2", [call("c1", "run_command")]),
			toolResult("3", "c1", "command not found", { isError: true, toolName: "run_command" }),
			assistant("4", [text("that failed")]),
		];
		const [tool] = runStepsFromEntries(entries, "4").filter((step) => step.kind === "tool");
		expect(tool).toMatchObject({ isError: true, output: "command not found" });
	});

	test("shows a tool call that never produced a result", () => {
		const entries: StepEntry[] = [
			userTurn("1"),
			assistant("2", [call("c1", "web_search")]),
			assistant("3", [text("no result came back")]),
		];
		const [tool] = runStepsFromEntries(entries, "3").filter((step) => step.kind === "tool");
		expect(tool).toMatchObject({ isError: false, output: "" });
	});

	// A turn is one activity window. Each window is a separate message in the transcript, so
	// expanding one answer must not repeat the work of an earlier window.
	test("scopes steps to the activity window that contains the entry", () => {
		const entries: StepEntry[] = [
			userTurn("1"),
			assistant("2", [text("first answer")]),
			userTurn("3"),
			assistant("4", [text("second answer")]),
		];
		expect(runStepsFromEntries(entries, "4")).toEqual([{ kind: "text", text: "second answer" }]);
		expect(runStepsFromEntries(entries, "2")).toEqual([{ kind: "text", text: "first answer" }]);
	});

	// Several assistant entries in one window are the tool rounds of a single answer, so the
	// steps of every round belong together.
	test("keeps multiple assistant entries of one window in one step list", () => {
		const entries: StepEntry[] = [
			userTurn("1"),
			assistant("2", [thinking("round one")]),
			assistant("3", [thinking("round two")]),
			assistant("4", [text("answer")]),
		];
		expect(runStepsFromEntries(entries, "4")).toEqual([
			{ kind: "thinking", text: "round one" },
			{ kind: "thinking", text: "round two" },
			{ kind: "text", text: "answer" },
		]);
	});

	// A steer is appended as another activity window in the middle of the same run. The final
	// answer must still show the rounds before the steer, not just the last window.
	test("collects steps from before a steer within the same run", () => {
		const entries: StepEntry[] = [
			userTurn("1"),
			assistant("2", [thinking("first thought"), call("c1", "web_search")], {
				stopReason: "toolUse",
			}),
			toolResult("3", "c1", "search hit"),
			userTurn("4"),
			assistant("5", [thinking("second thought"), text("answer")], {
				stopReason: "stop",
			}),
		];
		expect(runStepsFromEntries(entries, "5")).toEqual([
			{ kind: "thinking", text: "first thought" },
			{
				argumentsText: "{}",
				isError: false,
				kind: "tool",
				output: "search hit",
				toolName: "web_search",
			},
			{ kind: "thinking", text: "second thought" },
			{ kind: "text", text: "answer" },
		]);
	});

	test("returns nothing for an entry that is not in the transcript", () => {
		expect(runStepsFromEntries([userTurn("1")], "missing")).toEqual([]);
	});

	// A multi-round run has several assistant entries; every round's work belongs to the answer.
	test("collects every tool round of one run", () => {
		const entries: StepEntry[] = [
			userTurn("1"),
			assistant("2", [call("c1", "a")]),
			toolResult("3", "c1", "one"),
			assistant("4", [call("c2", "b")]),
			toolResult("5", "c2", "two"),
			assistant("6", [text("final")]),
		];
		const steps = runStepsFromEntries(entries, "6");
		expect(steps.filter((step) => step.kind === "tool")).toHaveLength(2);
		expect(steps.at(-1)).toEqual({ kind: "text", text: "final" });
	});

	test("preserves full stored tool output and arguments", () => {
		const entries: StepEntry[] = [
			userTurn("1"),
			assistant("2", [call("c1", "big", { body: "x".repeat(5_000) })]),
			toolResult("3", "c1", "y".repeat(50_000)),
			assistant("4", [text("done")]),
		];
		const [tool] = runStepsFromEntries(entries, "4").filter((step) => step.kind === "tool");
		if (tool?.kind !== "tool") throw new Error("expected a tool step");
		expect(tool.output).toBe("y".repeat(50_000));
		expect(tool.argumentsText).toBe(JSON.stringify({ body: "x".repeat(5_000) }));
	});

	test("ignores a malformed entry instead of throwing", () => {
		const entries: StepEntry[] = [
			{ id: "1", kind: "pi.assistant" },
			{ data: { anything: true }, id: "2", kind: "pi.assistant" },
			{ id: "3", kind: "pi.assistant", model: [null] },
			assistant("4", [text("still works")]),
		];
		expect(runStepsFromEntries(entries, "4")).toEqual([{ kind: "text", text: "still works" }]);
	});

	// The panel shows the turn's elapsed time. The transcript has no wall clock for the turn, so
	// the duration is the sum of the per-message `durationMs` the provider reports.
	test("sums the model and tool time of the turn", () => {
		const entries: StepEntry[] = [
			userTurn("1"),
			{
				id: "2",
				kind: "pi.assistant",
				model: [{ content: [call("c1", "a")], durationMs: 1_200, role: "assistant" }],
			},
			{
				id: "3",
				kind: "pi.tool-result",
				model: [
					{
						content: [{ text: "done", type: "text" }],
						durationMs: 300,
						isError: false,
						role: "toolResult",
						toolCallId: "c1",
						toolName: "a",
					},
				],
			},
			{
				id: "4",
				kind: "pi.assistant",
				model: [{ content: [text("answer")], durationMs: 500, role: "assistant" }],
			},
		];
		const result = collectRunSteps(entries, "4");
		expect(result.durationSeconds).toBe(2);
	});

	test("omits the duration when the entries carry no timing", () => {
		const entries: StepEntry[] = [userTurn("1"), assistant("2", [text("answer")])];
		expect(collectRunSteps(entries, "2").durationSeconds).toBeUndefined();
	});

	test("ignores timing of an earlier turn", () => {
		const entries: StepEntry[] = [
			userTurn("1"),
			{ id: "2", kind: "pi.assistant", model: [{ content: [text("old")], durationMs: 9_000 }] },
			userTurn("3"),
			{ id: "4", kind: "pi.assistant", model: [{ content: [text("new")], durationMs: 400 }] },
		];
		expect(collectRunSteps(entries, "4").durationSeconds).toBe(0.4);
	});
});

describe("rounds from durable entries", () => {
	// The durable transcript is the authority on what a tool returned. Building rounds from it
	// is how settlement keeps a fast call's real output even when the live poll never saw it.
	test("builds authoritative rounds with real outputs, errors, and timing", () => {
		const entries: StepEntry[] = [
			userTurn("1"),
			assistant("2", [thinking("look it up"), call("c1", "web_search", { q: "fixture" })], {
				durationMs: 1_200,
				model: "model-1",
				provider: "provider-1",
				stopReason: "toolUse",
			}),
			toolResult("3", "c1", "search hit", { durationMs: 300 }),
			assistant("4", [thinking("now read"), call("c2", "run_command")], {
				durationMs: 800,
				stopReason: "toolUse",
			}),
			toolResult("5", "c2", "command failed", {
				durationMs: 50,
				isError: true,
				toolName: "run_command",
			}),
			assistant("6", [text("done")], { durationMs: 400, stopReason: "stop" }),
		];

		const rounds = roundsFromEntries(entries, "6");
		expect(rounds).toHaveLength(3);
		expect(rounds[0]).toMatchObject({
			durationMs: 1_200,
			model: { modelId: "model-1", providerId: "provider-1" },
			roundIndex: 0,
			stopReason: "toolUse",
			thinking: "look it up",
			toolCalls: [
				{
					argumentsText: '{"q":"fixture"}',
					callId: "c1",
					durationMs: 300,
					isError: false,
					output: "search hit",
					status: "done",
					toolName: "web_search",
				},
			],
		});
		expect(rounds[1]).toMatchObject({
			roundIndex: 1,
			toolCalls: [
				{
					callId: "c2",
					durationMs: 50,
					isError: true,
					output: "command failed",
					status: "done",
					toolName: "run_command",
				},
			],
		});
		expect(rounds[2]).toMatchObject({ roundIndex: 2, stopReason: "stop", toolCalls: [] });
	});

	test("scopes rounds to the turn that ends at the entry", () => {
		const entries: StepEntry[] = [
			userTurn("1"),
			assistant("2", [call("old", "web_search")], { stopReason: "toolUse" }),
			toolResult("3", "old", "old hit"),
			assistant("4", [text("first answer")]),
			userTurn("5"),
			assistant("6", [call("new", "web_search")], { stopReason: "toolUse" }),
			toolResult("7", "new", "new hit"),
			assistant("8", [text("second answer")]),
		];
		const rounds = roundsFromEntries(entries, "8");
		expect(rounds).toHaveLength(2);
		expect(rounds[0]?.toolCalls).toMatchObject([{ callId: "new", output: "new hit" }]);
	});
});

const livePendingRound = (): RunRound[] => [
	{
		roundIndex: 0,
		stopReason: "toolUse",
		thinking: "live reasoning",
		toolCalls: [
			{
				argumentsText: '{"q":"fixture"}',
				callId: "c1",
				isError: false,
				output: "",
				status: "pending",
				toolName: "web_search",
			},
		],
	},
];

describe("reconcile rounds with durable entries", () => {
	test("fills a pending call with its durable output and error", () => {
		const entries: StepEntry[] = [
			userTurn("1"),
			assistant("2", [thinking("look it up"), call("c1", "web_search", { q: "fixture" })], {
				stopReason: "toolUse",
			}),
			toolResult("3", "c1", "durable hit", { isError: true }),
			assistant("4", [text("done")]),
		];
		const rounds = reconcileRoundsWithEntries(livePendingRound(), entries, "4");
		// The durable turn also has the final answer round, which the live view had not closed.
		expect(rounds).toHaveLength(2);
		expect(rounds[0]).toMatchObject({
			roundIndex: 0,
			thinking: "look it up",
			toolCalls: [
				{
					callId: "c1",
					isError: true,
					output: "durable hit",
					status: "done",
				},
			],
		});
		expect(rounds[1]).toMatchObject({ roundIndex: 1, toolCalls: [] });
	});

	test("keeps a live-only round the durable entries do not repeat", () => {
		const entries: StepEntry[] = [userTurn("1"), assistant("2", [text("answer")])];
		const live: RunRound[] = [
			{
				roundIndex: 0,
				stopReason: "toolUse",
				toolCalls: [
					{
						argumentsText: "{}",
						callId: "c9",
						isError: false,
						output: "live only",
						status: "done",
						toolName: "read",
					},
				],
			},
			{ roundIndex: 1, stopReason: "stop", toolCalls: [] },
		];
		const rounds = reconcileRoundsWithEntries(live, entries, "2");
		expect(rounds).toHaveLength(2);
		expect(rounds[0]?.toolCalls).toMatchObject([{ callId: "c9", output: "live only" }]);
	});

	test("reports incomplete rounds that need durable reconciliation", () => {
		expect(roundsNeedReconciliation(livePendingRound())).toBe(true);
		expect(
			roundsNeedReconciliation([
				{
					roundIndex: 0,
					toolCalls: [
						{
							argumentsText: "{}",
							callId: "c1",
							isError: false,
							output: "",
							status: "done",
							toolName: "read",
						},
					],
				},
			]),
		).toBe(true);
		expect(
			roundsNeedReconciliation([
				{
					roundIndex: 0,
					toolCalls: [
						{
							argumentsText: "{}",
							callId: "c1",
							isError: false,
							output: "content",
							status: "done",
							toolName: "read",
						},
					],
				},
			]),
		).toBe(false);
	});
});
