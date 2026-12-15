import { describe, expect, test } from "bun:test";
import type { GoalRecord } from "@tsukaima/contracts";
import { runGoalHostTurn } from "../src/services/goals/goal-host-turn.ts";

const syntheticGoal = { durableConversationId: "goal:synthetic" } as GoalRecord;

describe("Goal host turn bridge", () => {
	test("returns the host background result text", async () => {
		const host = {
			async abortConversation() {},
			async submitBackgroundTurn() {
				return {
					activityId: "activity-1",
					entryId: "entry-1",
					requestId: "request-1",
					submissionRequestId: "submission-1",
					text: "GOAL_DONE: synthetic completion",
				};
			},
		};

		const result = await runGoalHostTurn(host, {
			goal: syntheticGoal,
			prompt: "Synthetic prompt",
			signal: new AbortController().signal,
		});

		expect(result.text).toBe("GOAL_DONE: synthetic completion");
	});

	test("aborts the dedicated Goal conversation when the step signal is cancelled", async () => {
		let abortCalls = 0;
		const host = {
			async abortConversation() {
				abortCalls += 1;
			},
			submitBackgroundTurn() {
				return new Promise<never>(() => {});
			},
		};
		const controller = new AbortController();

		const turn = runGoalHostTurn(host, {
			goal: syntheticGoal,
			prompt: "Synthetic prompt",
			signal: controller.signal,
		});
		controller.abort();

		await expect(turn).rejects.toThrow("goal_turn_aborted");
		expect(abortCalls).toBe(1);
	});

	test("forwards attached images to submitBackgroundTurn for multimodal Goal vision", async () => {
		let capturedImages: readonly { readonly data: string; readonly mimeType: string }[] | undefined;
		const host = {
			async abortConversation() {},
			async submitBackgroundTurn(input: {
				readonly images?: readonly { readonly data: string; readonly mimeType: string }[];
			}) {
				capturedImages = input.images;
				return {
					activityId: "activity-2",
					entryId: "entry-2",
					requestId: "request-2",
					submissionRequestId: "submission-2",
					text: "GOAL_CONTINUE: saw frame",
				};
			},
		};

		const result = await runGoalHostTurn(host, {
			goal: syntheticGoal,
			images: [{ data: "QUJDRA==", mimeType: "image/png" }],
			prompt: "Inspect screen",
			signal: new AbortController().signal,
		});

		expect(result.text).toBe("GOAL_CONTINUE: saw frame");
		expect(capturedImages).toEqual([{ data: "QUJDRA==", mimeType: "image/png" }]);
	});
});
