import { MODEL_ROUTING_ROLES } from "@tsukaima/contracts";
import type { ModelUsageRecord } from "@tsukaima/core";
import type { PluginModelInfo } from "@tsukaima/sdk";
import type { TsukaimaApiContext } from "./base.ts";
import { resolvedModelVisionCapable } from "../services/model-role-routing.ts";

export function toCatalogEntry(model: PluginModelInfo) {
	return {
		...(model.api === undefined ? {} : { api: model.api }),
		capabilities: [...model.capabilities],
		...(model.contextWindow === undefined ? {} : { contextWindow: model.contextWindow }),
		...(model.free === undefined ? {} : { free: model.free }),
		id: model.id,
		...(model.input === undefined ? {} : { input: [...model.input] }),
		...(model.maxOutputTokens === undefined ? {} : { maxOutputTokens: model.maxOutputTokens }),
		...(model.modelType === undefined ? {} : { modelType: model.modelType }),
		...(model.name === undefined ? {} : { name: model.name }),
		...(model.output === undefined ? {} : { output: [...model.output] }),
		...(model.pluginId === undefined ? {} : { pluginId: model.pluginId }),
		providerId: model.providerId,
		...(model.reasoning === undefined
			? {}
			: {
					reasoning: {
						...(model.reasoning.default === undefined ? {} : { default: model.reasoning.default }),
						levels: [...model.reasoning.levels],
					},
				}),
		...(model.vendor === undefined ? {} : { vendor: model.vendor }),
	};
}

/** Per-role usage totals; optional duration/cost fields only appear when a record carried them. */
export interface RoleUsageAggregate {
	readonly audioSeconds?: number;
	readonly audioVideoSeconds?: number;
	readonly cachedInputTokens?: number;
	readonly calls: number;
	readonly costUsd?: number;
	readonly inputTokens: number;
	readonly outputTokens: number;
	readonly thoughtTokens?: number;
}

type NumericUsageField =
	| "audioSeconds"
	| "audioVideoSeconds"
	| "cachedInputTokens"
	| "costUsd"
	| "thoughtTokens";

function sumOptional(
	records: readonly ModelUsageRecord[],
	field: NumericUsageField,
): number | undefined {
	let total = 0;
	let seen = false;
	for (const record of records) {
		const value = record[field];
		if (value !== undefined) {
			total += value;
			seen = true;
		}
	}
	return seen ? total : undefined;
}

/** Sums one role's ledger records, leaving absent optional fields out of the output entirely. */
export function aggregateRoleUsage(records: readonly ModelUsageRecord[]): RoleUsageAggregate {
	const thoughtTokens = sumOptional(records, "thoughtTokens");
	const cachedInputTokens = sumOptional(records, "cachedInputTokens");
	const audioSeconds = sumOptional(records, "audioSeconds");
	const audioVideoSeconds = sumOptional(records, "audioVideoSeconds");
	const costUsd = sumOptional(records, "costUsd");
	return {
		calls: records.reduce((total, record) => total + (record.count ?? 1), 0),
		inputTokens: records.reduce((total, record) => total + record.inputTokens, 0),
		outputTokens: records.reduce((total, record) => total + record.outputTokens, 0),
		...(thoughtTokens === undefined ? {} : { thoughtTokens }),
		...(cachedInputTokens === undefined ? {} : { cachedInputTokens }),
		...(audioSeconds === undefined ? {} : { audioSeconds }),
		...(audioVideoSeconds === undefined ? {} : { audioVideoSeconds }),
		...(costUsd === undefined ? {} : { costUsd }),
	};
}

/**
 * Per-role routing truth: which models each role may use, what the host would call right now, and
 * how that model was chosen. The settings UI renders this instead of guessing from bare ids.
 */
export async function modelRoutingView(context: TsukaimaApiContext) {
	const lifecycle = context.lifecycle;
	const resolver = lifecycle.modelRoleResolver;
	const catalog = await lifecycle.pluginHost.listModels();
	const usage = lifecycle.modelUsageLedger.records;
	const roles = await Promise.all(
		MODEL_ROUTING_ROLES.map(async (capability) => {
			const eligible = await lifecycle.pluginHost
				.listModels({ capability })
				.catch(() => [] as readonly PluginModelInfo[]);
			const resolved = await resolver.resolve(capability).catch(() => undefined);
			const candidates = resolver.policyCandidates(capability);
			const usageRecords = usage.filter((record) => record.capability === capability);
			return {
				capability,
				eligible: eligible.map(toCatalogEntry),
				fallbacks: candidates.slice(1).map((candidate) => ({
					modelId: candidate.modelId,
					providerId: candidate.providerId,
				})),
				...(candidates[0] === undefined
					? {}
					: {
							primary: {
								modelId: candidates[0].modelId,
								providerId: candidates[0].providerId,
							},
						}),
				...(resolved === undefined
					? {}
					: {
							resolved: {
								modelId: resolved.target.modelId,
								providerId: resolved.target.providerId,
								source: resolved.source,
								visionCapable: resolvedModelVisionCapable(catalog, resolved.target),
							},
						}),
				unavailable:
					resolved !== undefined &&
					!eligible.some(
						(model) =>
							model.id === resolved.target.modelId &&
							model.providerId === resolved.target.providerId,
					),
				usage: aggregateRoleUsage(usageRecords),
			};
		}),
	);
	return { catalog: catalog.map(toCatalogEntry), roles };
}
