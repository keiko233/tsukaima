import type { ModelPolicy, ModelRef } from "@tsukaima/core";
import { hasVisionInput, MODEL_CAPABILITIES, type PluginModelInfo } from "@tsukaima/sdk";
import type { ModelRoutingSource, ModelRoutingRole } from "@tsukaima/contracts";
import { nativeDecisionProviderId } from "./decision-models.ts";

/** One provider/model pair the host may call for a role. */
export interface ModelRoleTarget {
	readonly modelId: string;
	readonly providerId: string;
}

export interface ResolvedModelRole {
	readonly source: ModelRoutingSource;
	readonly target: ModelRoleTarget;
}

export interface ModelRoleCatalog {
	/** Models advertising `capability`, in catalog order. */
	readonly eligible: (capability: string) => Promise<readonly PluginModelInfo[]>;
	/** Every model from every configured provider. */
	readonly all: () => Promise<readonly PluginModelInfo[]>;
	/** Model currently serving conversations; the last-resort fallback. */
	readonly active: () => ModelRoleTarget | undefined;
}

export interface ModelRoleResolverOptions {
	readonly catalog: ModelRoleCatalog;
	readonly policies: () => readonly ModelPolicy[];
	/** Bare-id runtime settings, still honored for backward compatibility. */
	readonly runtimeModelIds?: () => Promise<Partial<Record<ModelRoutingRole, string>>>;
}

/** Roles whose legacy runtime setting carries a bare model id. */
const RUNTIME_SETTING_ROLES = new Set<string>([
	MODEL_CAPABILITIES.decisionChoice,
	MODEL_CAPABILITIES.sidechat,
	MODEL_CAPABILITIES.embedding,
]);

/**
 * Roles a specific wire protocol serves. They must never fall back to the active conversation
 * model, because that plain chat model cannot speak the protocol (e.g. Live Interactions).
 */
const PROTOCOL_SPECIFIC_ROLES = new Set<string>(["audio.live_interactive"]);

const empty = (): ResolvedModelRole | undefined => undefined;

function findTarget(
	models: readonly PluginModelInfo[],
	ref: ModelRef,
): ModelRoleTarget | undefined {
	const match = models.find(
		(model) => model.id === ref.modelId && model.providerId === ref.providerId,
	);
	return match === undefined ? undefined : { modelId: match.id, providerId: match.providerId };
}

/** Whether the resolved target advertises image input in the live catalog. */
export function resolvedModelVisionCapable(
	catalog: readonly PluginModelInfo[],
	target: ModelRoleTarget,
): boolean {
	const model = catalog.find(
		(candidate) => candidate.providerId === target.providerId && candidate.id === target.modelId,
	);
	return model !== undefined && hasVisionInput(model);
}

/**
 * Resolves the model that serves one role, in the order the host itself uses:
 * an explicit `modelPolicies` entry (primary then fallbacks), then the legacy bare-id runtime
 * setting, then the role's capability catalog, then the active conversation model.
 *
 * Every step is observable: the returned `source` is what the settings UI shows, so an operator
 * never has to guess which model a background role actually calls.
 */
export class ModelRoleResolver {
	readonly #catalog: ModelRoleCatalog;
	readonly #policies: () => readonly ModelPolicy[];
	readonly #runtimeModelIds: ModelRoleResolverOptions["runtimeModelIds"];

	constructor(options: ModelRoleResolverOptions) {
		this.#catalog = options.catalog;
		this.#policies = options.policies;
		this.#runtimeModelIds = options.runtimeModelIds;
	}

	policyFor(capability: string): ModelPolicy | undefined {
		return this.#policies().find((policy) => policy.capability === capability);
	}

	/** Ordered primary + fallback candidates, when a policy is configured for the role. */
	policyCandidates(capability: string): readonly ModelRef[] {
		const policy = this.policyFor(capability);
		if (policy === undefined) return [];
		return [policy.primary, ...(policy.fallbacks ?? [])];
	}

	/**
	 * `requested` is a conversation-level override; it wins over every configured default so a
	 * per-conversation choice keeps working.
	 */
	async resolve(capability: string, requested?: string): Promise<ResolvedModelRole | undefined> {
		const trimmed = requested?.trim();
		if (trimmed !== undefined && trimmed.length > 0) {
			const fromOverride = await this.#fromRequested(capability, trimmed);
			if (fromOverride !== undefined) return fromOverride;
		}
		const fromPolicy = await this.#fromPolicy(capability);
		if (fromPolicy !== undefined) return fromPolicy;
		const fromRuntime = await this.#fromRuntimeSetting(capability);
		if (fromRuntime !== undefined) return fromRuntime;
		const eligible = await this.#eligible(capability);
		const first = eligible[0];
		if (first !== undefined) {
			return { source: "catalog", target: { modelId: first.id, providerId: first.providerId } };
		}
		if (PROTOCOL_SPECIFIC_ROLES.has(capability)) return empty();
		const active = this.#catalog.active();
		return active === undefined ? empty() : { source: "active", target: active };
	}

	/** Ordered candidates a policy would try, resolved against the live catalog. */
	async #fromPolicy(capability: string): Promise<ResolvedModelRole | undefined> {
		const candidates = this.policyCandidates(capability);
		if (candidates.length === 0) return undefined;
		const eligible = await this.#eligible(capability);
		// A role with no advertised model still honors an explicit policy, so an operator can
		// route a role that no provider tags yet.
		const known = eligible.length > 0 ? eligible : await this.#catalog.all().catch(() => []);
		for (const [index, candidate] of candidates.entries()) {
			const target = findTarget(known, candidate);
			if (target !== undefined) {
				return { source: index === 0 ? "policy" : "policy-fallback", target };
			}
		}
		return undefined;
	}

	async #fromRuntimeSetting(capability: string): Promise<ResolvedModelRole | undefined> {
		if (!RUNTIME_SETTING_ROLES.has(capability)) return undefined;
		const configured = (await this.#runtimeModelIds?.().catch(() => undefined))?.[
			capability as ModelRoutingRole
		]?.trim();
		if (configured === undefined || configured.length === 0) return undefined;
		return await this.#fromRequested(capability, configured, "runtime-setting");
	}

	async #fromRequested(
		capability: string,
		requested: string,
		source: ModelRoutingSource = "policy",
	): Promise<ResolvedModelRole | undefined> {
		const nativeProviderId = nativeDecisionProviderId(requested);
		if (nativeProviderId !== undefined) {
			return { source: "native", target: { modelId: requested, providerId: nativeProviderId } };
		}
		const eligible = await this.#eligible(capability);
		const separator = requested.indexOf(":");
		if (separator > 0) {
			const providerId = requested.slice(0, separator);
			const modelId = requested.slice(separator + 1);
			const exact = eligible.find(
				(model) => model.providerId === providerId && model.id === modelId,
			);
			if (exact !== undefined) {
				return { source, target: { modelId: exact.id, providerId: exact.providerId } };
			}
		}
		const active = this.#catalog.active();
		const matches = eligible.filter((model) => model.id === requested);
		const match = matches.find((model) => model.providerId === active?.providerId) ?? matches[0];
		if (match !== undefined) {
			return { source, target: { modelId: match.id, providerId: match.providerId } };
		}
		// A configured id that the catalog no longer offers must not silently resolve to another
		// model; the caller decides whether to fall back.
		return undefined;
	}

	async #eligible(capability: string): Promise<readonly PluginModelInfo[]> {
		return await this.#catalog.eligible(capability).catch(() => []);
	}
}
