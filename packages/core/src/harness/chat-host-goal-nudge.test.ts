import { describe, expect, test } from "bun:test";
import { toolDefinition } from "@tanstack/ai";
import { fakeText } from "@tanstack/ai/testing";
import type { ModelMessage } from "@tanstack/ai";
import { z } from "zod";
import { evaluateChatStepGuard } from "./chat-host-step-guard.ts";
import { createRunTrackState } from "./run-track-state.ts";
import { TanStackConversationHost } from "./chat-host.ts";

const TOOLS = [{ name: "synthetic_probe" }] as const;
const MESSAGES: ModelMessage[] = [{ content: "Inspect the synthetic stage", role: "user" }];

function providerText(messages: readonly ModelMessage[]): string {
	return messages
		.map((message) => (typeof message.content === "string" ? message.content : ""))
		.join("\n");
}

function makeGoalRun() {
	return createRunTrackState({
		kind: "background",
		model: undefined,
		operationId: "op-goal-1",
		runningRequest: "synthetic goal",
		startedAtMs: 1_000,
		submissionRequestId: "req-goal-1",
	});
}

describe("goal notebook nudge guard", () => {
	test("injects the ephemeral guard before the next model round without persisting it", async () => {
		const run = makeGoalRun();
		let callbackCalls = 0;
		const consumeGoalNudge = () => {
			callbackCalls += 1;
			return callbackCalls === 2 ? "Record the synthetic notes now." : undefined;
		};
		const first = evaluateChatStepGuard({
			consumeGoalNudge,
			conversationId: "goal:goal-1",
			providerMessages: MESSAGES,
			run,
			surface: "goal",
			tools: TOOLS,
		});
		expect(first.guardKind).toBe("none");

		const second = evaluateChatStepGuard({
			consumeGoalNudge,
			conversationId: "goal:goal-1",
			providerMessages: MESSAGES,
			run,
			surface: "goal",
			tools: TOOLS,
		});
		expect(second.guardKind).toBe("goal-notebook-nudge");
		expect([...second.tools]).toEqual([...TOOLS]);
		expect(String(second.providerMessages.at(-1)?.content)).toContain(
			'<harness-guard kind="goal-notebook-nudge">',
		);
		expect(String(second.providerMessages.at(-1)?.content)).toContain(
			"Record the synthetic notes now.",
		);
	});

	test("never calls the Goal nudge for chat, workspace, or an absent callback", () => {
		let calls = 0;
		const consumeGoalNudge = () => {
			calls += 1;
			return "Record the synthetic notes now.";
		};
		for (const surface of ["chat", "workspace"] as const) {
			const result = evaluateChatStepGuard({
				consumeGoalNudge,
				conversationId: "goal:goal-1",
				providerMessages: MESSAGES,
				run: makeGoalRun(),
				surface,
				tools: TOOLS,
			});
			expect(result.guardKind).toBe("none");
			expect(result.providerMessages).toEqual(MESSAGES);
		}
		expect(calls).toBe(0);

		const absent = evaluateChatStepGuard({
			conversationId: "goal:goal-1",
			providerMessages: MESSAGES,
			run: makeGoalRun(),
			surface: "goal",
			tools: TOOLS,
		});
		expect(absent.guardKind).toBe("none");
		expect(absent.providerMessages).toEqual(MESSAGES);
	});

	test("reaches the model on a background Goal turn but leaves the durable transcript clean", async () => {
		const probe = toolDefinition({
			description: "Synthetic Goal tool for guard testing",
			inputSchema: z.object({ step: z.number() }),
			name: "synthetic_probe",
		}).server(async ({ step }) => ({ step }));
		const adapter = fakeText({ model: "fake-goal-guard" });
		const providerRequests: ModelMessage[][] = [];
		adapter.setResponses([
			({ request }) => {
				providerRequests.push([...request.messages]);
				return { toolCalls: [{ input: { step: 1 }, name: "synthetic_probe" }] };
			},
			({ request }) => {
				providerRequests.push([...request.messages]);
				return { text: "Synthetic Goal turn finished." };
			},
		]);
		let nudgeCalls = 0;
		const host = new TanStackConversationHost({
			adapter,
			consumeGoalNudge: () => {
				nudgeCalls += 1;
				return nudgeCalls === 2 ? "Record the synthetic coordinates." : undefined;
			},
			readConversationKind: async () => "goal",
			toolRegistrations: [{ name: "synthetic_probe", surface: "both", tool: probe }],
		});

		try {
			const conversationId = await host.createConversation();
			await host.submitBackgroundTurn({
				conversationId,
				kind: "proactive",
				prompt: "Run one synthetic Goal step.",
			});
			expect(providerRequests).toHaveLength(2);
			expect(providerText(providerRequests[0]!)).not.toContain("goal-notebook-nudge");
			expect(providerText(providerRequests[1]!)).toContain(
				'<harness-guard kind="goal-notebook-nudge">',
			);
			expect(nudgeCalls).toBe(2);

			const session = await host.openSession(conversationId);
			const transcript = await session.transcript();
			expect(JSON.stringify(transcript)).not.toContain("goal-notebook-nudge");
			expect(JSON.stringify(transcript)).not.toContain("Record the synthetic coordinates.");
		} finally {
			await host.close();
		}
	});
});
