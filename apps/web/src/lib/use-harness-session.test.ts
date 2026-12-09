import { describe, expect, test } from "bun:test";
import type { SessionViewState } from "@tanstack/ai-harness/view";
import { createEmptySessionViewState, projectHarnessLiveTurn } from "./use-harness-session";

function stateWith(overrides: Partial<SessionViewState> = {}): SessionViewState {
	return {
		...createEmptySessionViewState("thread-1"),
		connection: "open",
		...overrides,
	};
}

describe("projectHarnessLiveTurn", () => {
	test("returns undefined when session is idle and settled", () => {
		const state = stateWith({
			messages: [
				{ id: "msg-0", role: "user", text: "hi" },
				{ id: "msg-1", parts: [{ text: "hello", type: "text" }], role: "assistant" },
			],
			status: "idle",
		});
		expect(projectHarnessLiveTurn(state)).toBeUndefined();
	});

	test("projects reasoning, fast tool calls, and text without dropping completed tools", () => {
		const state = stateWith({
			messages: [
				{ id: "msg-0", role: "user", text: "check weather" },
				{
					id: "turn-op-1",
					parts: [
						{ text: "need to look up", type: "reasoning" },
						{
							args: { city: "Tokyo" },
							argsText: '{"city":"Tokyo"}',
							id: "call-1",
							name: "weather_lookup",
							result: { tempC: 18 },
							status: "done",
							type: "tool-call",
						},
						{ text: "It is 18C.", type: "text" },
					],
					role: "assistant",
				},
			],
			status: "running",
		});

		const turn = projectHarnessLiveTurn(state, { startedAtMs: 10_000 });
		expect(turn).toBeDefined();
		expect(turn?.parts).toHaveLength(3);
		expect(turn?.parts[0]).toEqual({ text: "need to look up", type: "reasoning" });
		expect(turn?.parts[1]).toMatchObject({
			id: "call-1",
			name: "weather_lookup",
			result: { tempC: 18 },
			status: "done",
			type: "tool-call",
		});
		expect(turn?.parts[2]).toEqual({ text: "It is 18C.", type: "text" });
	});

	test("does not leak an earlier completed assistant reply when a new remote turn is queued", () => {
		const state = stateWith({
			messages: [
				{ id: "msg-0", role: "user", text: "turn 1" },
				{ id: "msg-1", parts: [{ text: "old reply", type: "text" }], role: "assistant" },
			],
			status: "running",
		});

		const turn = projectHarnessLiveTurn(state, { startedAtMs: 20_000 });
		expect(turn).toBeDefined();
		expect(turn?.parts).toEqual([]);
	});

	test("includes saved mid-turn tool rounds before the active turn on reconnect", () => {
		const state = stateWith({
			messages: [
				{ id: "msg-0", role: "user", text: "inspect repo" },
				{
					id: "msg-1",
					parts: [
						{
							args: { path: "README.md" },
							argsText: '{"path":"README.md"}',
							id: "call-1",
							name: "read",
							result: "ok",
							status: "done",
							type: "tool-call",
						},
					],
					role: "assistant",
				},
				{
					id: "turn-op-2",
					parts: [{ text: "Reading complete.", type: "text" }],
					role: "assistant",
				},
			],
			connection: "reconnecting",
			status: "running",
		});

		const turn = projectHarnessLiveTurn(state, { startedAtMs: 30_000 });
		expect(turn?.connection).toBe("reconnecting");
		expect(turn?.parts).toHaveLength(2);
		expect(turn?.parts[0]).toMatchObject({ id: "call-1", name: "read", type: "tool-call" });
		expect(turn?.parts[1]).toEqual({ text: "Reading complete.", type: "text" });
	});

	test("holds settled turn during settledPending for zero-flicker transcript sync", () => {
		const state = stateWith({
			messages: [
				{ id: "msg-0", role: "user", text: "hi" },
				{
					id: "turn-op-3",
					parts: [{ text: "settled reply", type: "text" }],
					role: "assistant",
				},
			],
			status: "idle",
		});

		const held = projectHarnessLiveTurn(state, { settledPending: true, startedAtMs: 40_000 });
		expect(held).toBeDefined();
		expect(held?.parts).toEqual([{ text: "settled reply", type: "text" }]);

		const cleared = projectHarnessLiveTurn(state, { settledPending: false, startedAtMs: 40_000 });
		expect(cleared).toBeUndefined();
	});
});
