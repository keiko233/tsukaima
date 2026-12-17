import { describe, expect, test } from "bun:test";
import { createFastDecisionModelPort } from "../src/services/goals/fast-decision-model-port.ts";

const target = { modelId: "vision-model", providerId: "fixture-provider" };

describe("createFastDecisionModelPort", () => {
	test("resolves the decision.fast role and completes through PluginHost.completeModel", async () => {
		const roles: string[] = [];
		const completions: { capability: string; modelId?: string | undefined }[] = [];
		const port = createFastDecisionModelPort({
			pluginHost: () => ({
				completeModel: async (request, capability) => {
					completions.push({ capability, modelId: request.modelId });
					return { modelId: "vision-model", providerId: "fixture-provider", text: "{}" };
				},
			}),
			roles: {
				resolve: async (capability) => (roles.push(capability), { source: "policy", target }),
			},
		});

		expect(await port.resolve()).toEqual({ ...target, source: "policy" });
		await port.complete({ messages: [], modelId: "vision-model" });
		expect(roles).toEqual(["decision.fast"]);
		expect(completions).toEqual([{ capability: "decision.fast", modelId: "vision-model" }]);
	});

	test("treats unresolved roles and text-only native decision backends as unconfigured", async () => {
		const unresolved = createFastDecisionModelPort({
			pluginHost: () => ({ completeModel: async () => Promise.reject(new Error("unused")) }),
			roles: { resolve: async () => undefined },
		});
		expect(await unresolved.resolve()).toBeUndefined();

		const native = createFastDecisionModelPort({
			pluginHost: () => ({ completeModel: async () => Promise.reject(new Error("unused")) }),
			roles: {
				resolve: async () => ({
					source: "native",
					target: { modelId: "gemini-decision-1", providerId: "gemini-decision" },
				}),
			},
		});
		expect(await native.resolve()).toBeUndefined();
	});
});
