import { PluginDecisionClient } from "../src/services/goals/fast-decision-client.ts";

type EnvelopeHandler = (url: string, init: RequestInit) => Promise<Response>;

/**
 * Synthetic plugin model API for Fast-Path tests: adapts a fetch-shaped fixture handler (whose
 * `Response` body is the decision envelope) onto `FastDecisionModelPort.complete`, exposing the
 * outgoing request as `init.body` JSON with `model`, `input` (message parts), and `questions` text.
 */
export function makeFastDecisionClient(handler: EnvelopeHandler): PluginDecisionClient {
	return new PluginDecisionClient({
		models: {
			complete: async (request) => {
				const user = request.messages.find((message) => message.role === "user");
				const parts = Array.isArray(user?.content) ? user.content : [];
				const promptText =
					typeof user?.content === "string"
						? user.content
						: parts.map((part) => (part.type === "text" ? part.text : "")).join("\n");
				const questions = Object.fromEntries(
					[...promptText.matchAll(/^Question (\S+):/gmu)].map((match) => [match[1], true]),
				);
				const body = JSON.stringify({
					input: user?.content,
					questions,
					messages: request.messages,
					model: request.modelId,
				});
				const response = await handler("plugin-model://decision.fast", { body, method: "POST" });
				if (!response.ok) throw new Error(`Decision model HTTP ${response.status}`);
				return {
					modelId: request.modelId ?? "fixture-model",
					providerId: request.providerId ?? "fixture-provider",
					text: JSON.stringify(await response.json()),
				};
			},
			resolve: () => ({ modelId: "gemini-decision-2", providerId: "fixture-provider" }),
		},
	});
}
