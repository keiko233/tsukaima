import { describe, expect, test } from "bun:test";
import type { TargetedRiskVerifyRequest } from "@tsukaima/contracts";
import type { PluginModelCompleteRequest } from "@tsukaima/sdk";
import {
	FastDecisionApiError,
	PluginDecisionClient,
	UNCONFIGURED_FAST_DECISION_MODELS,
	type FastDecisionModelPort,
} from "../src/services/goals/fast-decision-client.ts";

const REQUEST: TargetedRiskVerifyRequest = {
	actionDescription: "Click the synthetic confirm button",
	fence: {
		agentBootNonce: "0123456789abcdef",
		devicePreemptSeq: 1,
		runnerRunEpoch: 2,
		topologyVersion: 1,
	},
	frameBytes: new Uint8Array([1, 2, 3]),
	frameSeq: 4,
	imageMime: "image/jpeg",
	objective: "Confirm a synthetic dialog",
	outputId: "DP-1",
	suspectRiskTags: [],
};

function portReturning(
	text: string | (() => Promise<string>),
	seen: PluginModelCompleteRequest[] = [],
): FastDecisionModelPort {
	return {
		complete: async (request) => {
			seen.push(request);
			return {
				modelId: request.modelId ?? "m",
				providerId: request.providerId ?? "p",
				text: typeof text === "string" ? text : await text(),
			};
		},
		resolve: () => ({ modelId: "vision-model", providerId: "fixture-provider" }),
	};
}

describe("PluginDecisionClient", () => {
	test("routes through the plugin model API with the image part and parses fenced JSON", async () => {
		const seen: PluginModelCompleteRequest[] = [];
		const client = new PluginDecisionClient({
			models: portReturning(
				'```json\n{"answers":{"q_targeted_risk":{"choice":"ALLOW_SAFE_PROCEED","probabilities":{"BLOCK_IRREVERSIBLE_HARM":0.08,"ALLOW_SAFE_PROCEED":0.92}}}}\n```',
				seen,
			),
		});

		const verdict = await client.verifyTargetedRisk(REQUEST, { timeoutMs: 5_000 });

		expect(verdict.irreversibleHarmProb).toBeCloseTo(0.08);
		expect(verdict.allowSafeProceedProb).toBeCloseTo(0.92);
		expect(verdict.inputTokens).toBeGreaterThan(0);
		expect(seen).toHaveLength(1);
		expect(seen[0]).toMatchObject({
			capability: "decision.fast",
			input: "image",
			modelId: "vision-model",
			providerId: "fixture-provider",
			temperature: 0,
		});
		const user = seen[0]!.messages.find((message) => message.role === "user")!;
		expect(Array.isArray(user.content)).toBe(true);
		expect((user.content as readonly { type: string }[])[0]?.type).toBe("image");
	});

	test("is unconfigured, and refuses to call, when no decision.fast model resolves", async () => {
		const client = new PluginDecisionClient({ models: UNCONFIGURED_FAST_DECISION_MODELS });
		expect(await client.isConfigured()).toBe(false);
		await expect(client.verifyTargetedRisk(REQUEST, { timeoutMs: 1_000 })).rejects.toMatchObject({
			kind: "unconfigured",
		});
	});

	test("rejects non-JSON model output as invalid_response", async () => {
		const client = new PluginDecisionClient({ models: portReturning("I think it is safe.") });
		const error = await client
			.verifyTargetedRisk(REQUEST, { timeoutMs: 1_000 })
			.catch((caught: unknown) => caught);
		expect(error).toBeInstanceOf(FastDecisionApiError);
		expect((error as FastDecisionApiError).kind).toBe("invalid_response");
		expect((error as FastDecisionApiError).isTransient).toBe(false);
	});

	test("maps a stalled model to a transient timeout", async () => {
		const client = new PluginDecisionClient({
			models: portReturning(() => new Promise<string>(() => {})),
		});
		const error = await client
			.verifyTargetedRisk(REQUEST, { timeoutMs: 20 })
			.catch((caught: unknown) => caught);
		expect((error as FastDecisionApiError).kind).toBe("timeout");
		expect((error as FastDecisionApiError).isTransient).toBe(true);
	});

	test("classifies provider failures and propagates caller aborts untouched", async () => {
		const rateLimited = new PluginDecisionClient({
			models: {
				complete: async () => {
					throw new Error("upstream returned 429 Too Many Requests");
				},
				resolve: () => ({ modelId: "m", providerId: "p" }),
			},
		});
		const error = await rateLimited
			.verifyTargetedRisk(REQUEST, { timeoutMs: 1_000 })
			.catch((caught: unknown) => caught);
		expect((error as FastDecisionApiError).kind).toBe("rate_limit");
		expect((error as FastDecisionApiError).isTransient).toBe(true);

		const controller = new AbortController();
		const stalled = new PluginDecisionClient({
			models: portReturning(() => new Promise<string>(() => {})),
		});
		const pending = stalled
			.verifyTargetedRisk(REQUEST, { signal: controller.signal, timeoutMs: 5_000 })
			.catch((caught: unknown) => caught);
		controller.abort(new Error("goal cancelled"));
		const aborted = await pending;
		expect(aborted).not.toBeInstanceOf(FastDecisionApiError);
		expect((aborted as Error).message).toBe("goal cancelled");
	});
});
