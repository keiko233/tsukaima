import { describe, expect, test } from "bun:test";
import { createRunTrackState } from "./run-track-state.ts";
import { evaluateChatStepGuard, recordRunToolGuardStep } from "./chat-host-step-guard.ts";

describe("chat-host-step-guard semantic repeat-loop wiring (ADR 0016)", () => {
	test("halts tool execution with semantic-repeat-loop guard when identical tool fingerprint repeats past threshold", () => {
		const run = createRunTrackState({
			kind: "chat",
			model: { modelId: "synthetic-model", providerId: "synthetic" },
			operationId: "op-loop-1",
			runningRequest: "check status",
			startedAtMs: 1_000,
			submissionRequestId: undefined,
		});
		const tools = [{ name: "web_search" }, { name: "memory_read" }];
		const messages = [{ content: "find release notes", role: "user" as const }];

		for (let i = 0; i < 3; i += 1) {
			recordRunToolGuardStep(run, "web_search", {
				maxRepeatFingerprint: 3,
				semanticFingerprint: "query=same-stale-term",
			});
		}
		const beforeTrip = evaluateChatStepGuard({
			providerMessages: messages,
			run,
			surface: "chat",
			tools,
		});
		expect(beforeTrip.guardKind).toBe("none");
		expect(beforeTrip.tools).toHaveLength(2);

		recordRunToolGuardStep(run, "web_search", {
			maxRepeatFingerprint: 3,
			semanticFingerprint: "query=same-stale-term",
		});
		const tripped = evaluateChatStepGuard({
			providerMessages: messages,
			run,
			surface: "chat",
			tools,
		});
		expect(tripped.guardKind).toBe("semantic-repeat-loop");
		expect(tripped.tools).toEqual([]);
	});
});
