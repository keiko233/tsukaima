import { MODEL_CAPABILITIES } from "@tsukaima/sdk";
import type { FastDecisionModelPort } from "./fast-decision-client.ts";
import type { ModelRoleResolver } from "../model-role-routing.ts";
import type { PluginHost } from "../plugin-host.ts";

export interface FastDecisionModelPortDeps {
	readonly pluginHost: () => Pick<PluginHost, "completeModel">;
	readonly roles: Pick<ModelRoleResolver, "resolve">;
}

/**
 * Adapts the host plugin model API to the Fast-Path decision client. The model is routed through
 * the `decision.fast` role (policy -> catalog -> active model) like every other role; native
 * decision backends are text-only and are never used for screenshots.
 */
export function createFastDecisionModelPort(
	deps: FastDecisionModelPortDeps,
): FastDecisionModelPort {
	return {
		complete: async (request) =>
			await deps.pluginHost().completeModel(request, MODEL_CAPABILITIES.decisionFast),
		resolve: async () => {
			const resolved = await deps.roles.resolve(MODEL_CAPABILITIES.decisionFast);
			if (resolved === undefined || resolved.source === "native") return undefined;
			return { ...resolved.target, source: resolved.source };
		},
	};
}
