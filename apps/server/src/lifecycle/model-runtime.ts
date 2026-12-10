import { randomUUID } from "node:crypto";
import { chat } from "@tanstack/ai";
import {
	ModelPolicyRouter,
	ModelUsageLedger,
	TanStackConversationHost,
	createCompositeModelPort,
	createFakeModel,
	type ModelPolicy,
	type ModelPort,
} from "@tsukaima/core";
import { modelPolicies, type TsukaimaDatabase } from "@tsukaima/db";
import { MODEL_CAPABILITIES, type PluginModelProvider } from "@tsukaima/sdk";
import { previewText, type Logger } from "../logging.ts";
import { readRuntimeSettings, type RuntimeSettings } from "../runtime-settings.ts";
import type { AiProviderRegistry } from "../services/ai-provider-registry.ts";
import type { ConversationPolicyService } from "../services/conversation-policy.ts";
import type { MemoryEmbeddingResult } from "../services/memory-service.ts";
import type { ModelRoleResolver } from "../services/model-role-routing.ts";
import type { PluginHost } from "../services/plugin-host.ts";

const CHAT_CAPABILITIES = new Set<string>([
	MODEL_CAPABILITIES.basicChat,
	MODEL_CAPABILITIES.reasoning,
	MODEL_CAPABILITIES.thinking,
	MODEL_CAPABILITIES.toolUse,
	MODEL_CAPABILITIES.vision,
	"coding",
	"chat.persona",
	"chat.fast",
]);

export interface LifecycleModelRuntimeDeps {
	readonly aiProviders: () => AiProviderRegistry;
	readonly conversationHost: () => TanStackConversationHost | undefined;
	readonly conversationPolicy: () => ConversationPolicyService;
	readonly domainDatabase: () => TsukaimaDatabase | undefined;
	readonly modelOverride: ModelPort | undefined;
	readonly modelRoleResolver: () => ModelRoleResolver;
	readonly modelUsageLedger: ModelUsageLedger;
	readonly pluginHost: () => PluginHost;
	readonly runtimeLog: Logger;
}

export class LifecycleModelRuntime {
	activeProviderId: string | undefined;
	memoryModel: ModelPort | undefined;
	modelRouter: ModelPolicyRouter | undefined;
	providerRestartRequired = false;
	routingPolicies: readonly ModelPolicy[] = [];
	private modelPortSignature: string | undefined;
	private agentDefaultsSignature: string | undefined;
	private readonly deps: LifecycleModelRuntimeDeps;

	constructor(deps: LifecycleModelRuntimeDeps) {
		this.deps = deps;
	}

	activeModelTarget(): { readonly modelId: string; readonly providerId: string } | undefined {
		const model = this.memoryModel;
		if (model === undefined || model.providerId === "fake") return undefined;
		return { modelId: model.modelId, providerId: model.providerId };
	}

	async initializeStartupModel(settings: RuntimeSettings): Promise<ModelPort> {
		const model = await this.createModelPort(settings);
		this.memoryModel = model;
		this.activeProviderId = model.providerId;
		return model;
	}

	async hydrateRouting(model: ModelPort): Promise<void> {
		const models = model.models
			.getProviders()
			.flatMap((provider) => model.models.getModels(provider.id));
		this.modelRouter = new ModelPolicyRouter(models);
		this.routingPolicies = await this.resolveRoutingPolicies(model);
	}

	async createModelPort(settings: RuntimeSettings): Promise<ModelPort> {
		if (this.deps.modelOverride !== undefined) return this.deps.modelOverride;
		const providers = this.deps.pluginHost().modelProviders();
		if (providers.length === 0) return this.fallbackFakeModel();
		const preferredProviderId = settings.modelProviderId ?? settings.chatModel?.providerId;
		const orderedProviders =
			preferredProviderId === undefined
				? providers
				: [
						...providers.filter((provider) => provider.id === preferredProviderId),
						...providers.filter((provider) => provider.id !== preferredProviderId),
					];
		const ports: ModelPort[] = [];
		for (const provider of orderedProviders) {
			try {
				if ((await provider.isConfigured?.()) === false) {
					this.deps.runtimeLog.debug("plugin model provider is not configured", {
						providerId: provider.id,
					});
					continue;
				}
				if (provider.listModels !== undefined) {
					const descriptors = await provider.listModels();
					if (
						descriptors.length > 0 &&
						!descriptors.some((descriptor) =>
							descriptor.capabilities.some((capability) => CHAT_CAPABILITIES.has(capability)),
						)
					) {
						continue;
					}
				}
				const port = (await provider.createPort({
					onMessage: (message) => {
						this.deps.modelUsageLedger.record(
							message as Parameters<typeof this.deps.modelUsageLedger.record>[0],
							"basic-chat",
						);
					},
				})) as ModelPort;
				ports.push(port);
				this.deps.runtimeLog.info("plugin model provider configured", { providerId: provider.id });
			} catch (error) {
				this.deps.runtimeLog.warn("plugin model provider unavailable; skipping", {
					error: error instanceof Error ? error.message : String(error),
					providerId: provider.id,
				});
			}
		}
		if (ports.length === 0) return this.fallbackFakeModel();
		return createCompositeModelPort(ports, {
			...(preferredProviderId === undefined ? {} : { providerId: preferredProviderId }),
			...(settings.chatModel?.modelId === undefined ? {} : { modelId: settings.chatModel.modelId }),
		});
	}

	async workspaceModelPort(providerId: string): Promise<ModelPort> {
		if (this.deps.modelOverride?.providerId === providerId) return this.deps.modelOverride;
		const provider = this.deps.pluginHost().modelProvider(providerId);
		if (provider !== undefined) {
			try {
				if ((await provider.isConfigured?.()) !== false) {
					return (await provider.createPort({
						onMessage: (message) => {
							this.deps.modelUsageLedger.record(
								message as Parameters<typeof this.deps.modelUsageLedger.record>[0],
								"basic-chat",
							);
						},
					})) as ModelPort;
				}
			} catch (error) {
				this.deps.runtimeLog.warn("workspace model provider unavailable; using host fallback", {
					error: error instanceof Error ? error.message : String(error),
					providerId,
				});
			}
		}
		if (this.deps.modelOverride !== undefined) return this.deps.modelOverride;
		return createFakeModel({
			onMessage: (message) => {
				this.deps.modelUsageLedger.record(message, "basic-chat");
			},
		});
	}

	resolveSyncAcpModelRef(ref: {
		readonly modelId: string;
		readonly providerId?: string;
	}): { readonly modelId: string; readonly providerId: string } | undefined {
		if (ref.providerId === undefined || this.deps.modelOverride?.providerId === ref.providerId) {
			return undefined;
		}
		const provider = this.deps.pluginHost().modelProvider(ref.providerId);
		if (
			provider === undefined ||
			(!provider.id.startsWith("acp:") && provider.runWorkspaceTurn === undefined)
		) {
			return undefined;
		}
		const configured = provider.isConfigured?.();
		if (configured === false || configured instanceof Promise) return undefined;
		const models = provider.listModels?.();
		if (!Array.isArray(models)) return undefined;
		const matched = models.find((model) => model.id === ref.modelId);
		return matched === undefined ? undefined : { modelId: matched.id, providerId: provider.id };
	}

	async resolveWorkspaceModelRef(ref: {
		readonly modelId?: string;
		readonly providerId?: string;
	}): Promise<{ readonly modelId: string; readonly providerId: string } | undefined> {
		const conversationHost = this.deps.conversationHost();
		if (ref.modelId !== undefined) {
			const hostMatch = conversationHost?.resolveModelRef({
				modelId: ref.modelId,
				...(ref.providerId === undefined ? {} : { providerId: ref.providerId }),
			});
			if (hostMatch !== undefined) return hostMatch;
		}
		const providerId =
			ref.providerId ?? conversationHost?.defaultModelRef.providerId ?? this.activeProviderId;
		if (providerId === undefined) return undefined;
		if (this.deps.modelOverride?.providerId === providerId) {
			const targetId = ref.modelId ?? this.deps.modelOverride.modelId;
			const model = this.deps.modelOverride.models.getModel(providerId, targetId);
			return model === undefined ? undefined : { modelId: model.id, providerId: model.provider };
		}
		const provider = this.deps.pluginHost().modelProvider(providerId);
		if (provider === undefined) return undefined;
		if ((await provider.isConfigured?.()) === false) return undefined;
		const models = (await provider.listModels?.()) ?? [];
		const targetModelId = ref.modelId ?? models[0]?.id;
		if (targetModelId === undefined) return undefined;
		if (!provider.id.startsWith("acp:") && provider.runWorkspaceTurn === undefined) {
			return conversationHost?.resolveModelRef({ modelId: targetModelId, providerId });
		}
		const matched = models.find((model) => model.id === targetModelId);
		return matched === undefined ? undefined : { modelId: matched.id, providerId: provider.id };
	}

	async refreshModelPort(settings?: RuntimeSettings): Promise<void> {
		const database = this.deps.domainDatabase();
		if (this.deps.modelOverride !== undefined || database === undefined) return;
		const effectiveSettings = settings ?? (await readRuntimeSettings(database));
		const model = await this.createModelPort(effectiveSettings);
		this.memoryModel = model;
		this.activeProviderId = model.providerId;
		const allModels = model.models
			.getProviders()
			.flatMap((provider) => model.models.getModels(provider.id));
		this.modelRouter = new ModelPolicyRouter(allModels);
		this.routingPolicies = await this.resolveRoutingPolicies(model);
		this.deps.conversationHost()?.setModel(model);
		const portSignature = JSON.stringify({
			modelId: model.modelId,
			models: allModels.map((entry) => `${entry.provider}:${entry.id}`).toSorted(),
			providerId: model.providerId,
		});
		if (portSignature !== this.modelPortSignature) {
			this.modelPortSignature = portSignature;
			this.agentDefaultsSignature = this.agentDefaultsKey(effectiveSettings);
			await this.deps.conversationPolicy().refreshAgentSettings();
		}
		const requestedProviderId = effectiveSettings.modelProviderId;
		this.providerRestartRequired =
			requestedProviderId !== undefined &&
			model.models.getProvider(requestedProviderId) === undefined &&
			requestedProviderId !== this.activeProviderId;
		this.deps.runtimeLog.debug("model port refreshed", {
			modelId: model.modelId,
			providerId: model.providerId,
			providerRestartRequired: this.providerRestartRequired,
		});
	}

	async applyRuntimeModelSettings(settings: RuntimeSettings): Promise<void> {
		const database = this.deps.domainDatabase();
		if (this.deps.modelOverride === undefined && database !== undefined) {
			await this.refreshModelPort(settings);
		} else {
			const requestedProviderId = settings.modelProviderId;
			this.providerRestartRequired =
				requestedProviderId !== undefined && requestedProviderId !== this.activeProviderId;
		}
		if (database !== undefined && this.deps.conversationHost() !== undefined) {
			const signature = this.agentDefaultsKey(settings);
			if (signature !== this.agentDefaultsSignature) {
				this.agentDefaultsSignature = signature;
				await this.deps.conversationPolicy().refreshAgentSettings();
			}
		}
	}

	private fallbackFakeModel(): ModelPort {
		this.deps.runtimeLog.info(
			"No plugin model provider configured; using deterministic fake model",
		);
		return createFakeModel({
			onMessage: (message) => this.deps.modelUsageLedger.record(message, "basic-chat"),
		});
	}

	private agentDefaultsKey(settings: RuntimeSettings): string {
		return JSON.stringify({
			chatModel: settings.chatModel ?? null,
			chatThinking: settings.chatThinking ?? null,
			hygieneModel: settings.hygieneModel ?? null,
			workspaceModel: settings.workspaceModel ?? null,
			workspaceThinking: settings.workspaceThinking ?? null,
		});
	}

	async resolveRoutingPolicies(model: ModelPort): Promise<readonly ModelPolicy[]> {
		const fallbackBasic: ModelPolicy = {
			capability: "basic-chat",
			primary: { modelId: model.modelId, providerId: model.providerId },
		};
		const database = this.deps.domainDatabase();
		if (database === undefined) return [fallbackBasic];
		const rows = await database.select().from(modelPolicies);
		const persisted: ModelPolicy[] = [];
		for (const row of rows) {
			if (row.isActive !== 1) continue;
			let fallbacks: ModelPolicy["fallbacks"];
			try {
				const parsed = JSON.parse(row.fallbacksJson) as unknown;
				if (Array.isArray(parsed)) {
					const valid = parsed.filter(
						(item): item is { modelId: string; providerId: string } =>
							typeof item === "object" &&
							item !== null &&
							typeof (item as { modelId?: unknown }).modelId === "string" &&
							typeof (item as { providerId?: unknown }).providerId === "string",
					);
					if (valid.length > 0) fallbacks = valid;
				}
			} catch {}
			const thinking =
				row.thinkingLevel === "off" ||
				row.thinkingLevel === "low" ||
				row.thinkingLevel === "medium" ||
				row.thinkingLevel === "high"
					? row.thinkingLevel
					: undefined;
			persisted.push({
				capability: row.capability,
				...(fallbacks === undefined ? {} : { fallbacks }),
				...(row.maxOutputTokens === null ? {} : { maxOutputTokens: row.maxOutputTokens }),
				primary: { modelId: row.primaryModel, providerId: row.primaryProvider },
				...(thinking === undefined ? {} : { thinking }),
			});
		}
		const persistedBasic = persisted.find((policy) => policy.capability === "basic-chat");
		const basicAvailable =
			persistedBasic !== undefined &&
			model.models.getModel(persistedBasic.primary.providerId, persistedBasic.primary.modelId) !==
				undefined;
		const basicPolicy = basicAvailable ? persistedBasic : fallbackBasic;
		return [basicPolicy, ...persisted.filter((policy) => policy.capability !== "basic-chat")];
	}

	async completeMemoryPrompt(
		prompt: string,
		modelId?: string,
		signal?: AbortSignal,
	): Promise<string | undefined> {
		const model = this.memoryModel;
		if (model === undefined) return undefined;
		const selected =
			model.models.getModel(model.providerId, modelId ?? model.modelId) ??
			(modelId === undefined
				? undefined
				: model.models
						.getProviders()
						.map((provider) => model.models.getModel(provider.id, modelId))
						.find((entry) => entry !== undefined)) ??
			model.models.getModel(model.providerId, model.modelId);
		if (selected === undefined) return undefined;
		const startedAt = performance.now();
		this.deps.runtimeLog.trace("memory prompt completion started", {
			modelId: selected.id,
			promptChars: prompt.length,
			promptPreview: previewText(prompt),
			providerId: selected.provider,
		});
		if (this.deps.modelOverride === undefined) {
			const builtIn = await this.deps.aiProviders().resolveAdapter({
				modelId: selected.id,
				providerId: selected.provider,
				thinking: "low",
			});
			if (builtIn !== undefined) {
				const abortController = new AbortController();
				const onAbort = () => abortController.abort(signal?.reason);
				if (signal?.aborted === true) abortController.abort(signal.reason);
				else signal?.addEventListener("abort", onAbort, { once: true });
				try {
					const result = await chat({
						abortController,
						adapter: builtIn.adapter,
						messages: [{ content: prompt, role: "user" }],
						...(builtIn.supportsReasoning ? { reasoning: "low" as const } : {}),
						stream: false,
						threadId: randomUUID(),
					});
					this.deps.runtimeLog.debug("memory prompt completion finished", {
						durationMs: Math.round(performance.now() - startedAt),
						modelId: selected.id,
						outputChars: result.text.length,
						providerId: selected.provider,
					});
					return result.text;
				} finally {
					signal?.removeEventListener("abort", onAbort);
				}
			}
		}
		const response = await model.models.completeSimple(
			selected,
			{
				messages: [{ content: prompt, role: "user", timestamp: Date.now() }],
			},
			{
				reasoning: "low",
				...(signal === undefined ? {} : { signal }),
			},
		);
		const text = response.content
			.filter(
				(part): part is { readonly text: string; readonly type: "text" } => part.type === "text",
			)
			.map((part) => part.text)
			.join("");
		this.deps.runtimeLog.debug("memory prompt completion finished", {
			durationMs: Math.round(performance.now() - startedAt),
			modelId: selected.id,
			outputChars: text.length,
			providerId: selected.provider,
		});
		return text;
	}

	async embedMemoryTexts(texts: readonly string[]): Promise<MemoryEmbeddingResult> {
		let lastReason = "no embedding provider is configured";
		let sawError = false;
		for (const { modelId, provider } of await this.embeddingTargetsInOrder()) {
			const startedAt = performance.now();
			try {
				if ((await provider.isConfigured?.()) === false) {
					lastReason = `embedding provider ${provider.id} is not configured`;
					continue;
				}
				const request = { texts, ...(modelId === undefined ? {} : { modelId }) };
				const result =
					provider.embed !== undefined
						? await provider.embed(request)
						: provider.embedding === undefined
							? undefined
							: await provider.embedding.embed(request);
				if (result === undefined) {
					lastReason = `embedding provider ${provider.id} returned no result`;
					continue;
				}
				if (result.vectors.length !== texts.length) {
					sawError = true;
					lastReason = `embedding provider ${provider.id} returned ${result.vectors.length} vectors for ${texts.length} texts`;
					continue;
				}
				if (
					result.vectors.some(
						(vector) => vector.length === 0 || !vector.every((value) => Number.isFinite(value)),
					)
				) {
					sawError = true;
					lastReason = `embedding provider ${provider.id} returned an empty or non-finite vector`;
					continue;
				}
				this.deps.runtimeLog.debug("memory texts embedded", {
					count: texts.length,
					durationMs: Math.round(performance.now() - startedAt),
					modelId: result.modelId,
					providerId: provider.id,
				});
				return { modelId: result.modelId, status: "ok", vectors: result.vectors };
			} catch (error) {
				sawError = true;
				lastReason = error instanceof Error ? error.message : String(error);
				this.deps.runtimeLog.debug("memory embedding provider skipped", {
					count: texts.length,
					error: lastReason,
					providerId: provider.id,
				});
			}
		}
		return { reason: lastReason, status: sawError ? "error" : "unavailable" };
	}

	private async embeddingTargetsInOrder(): Promise<
		readonly { readonly modelId?: string; readonly provider: PluginModelProvider }[]
	> {
		const providers = this.deps.pluginHost().modelProviders();
		const candidates = this.deps.modelRoleResolver().policyCandidates(MODEL_CAPABILITIES.embedding);
		if (candidates.length === 0) return providers.map((provider) => ({ provider }));
		const ordered: { readonly modelId?: string; readonly provider: PluginModelProvider }[] = [];
		for (const candidate of candidates) {
			const provider = providers.find((entry) => entry.id === candidate.providerId);
			if (provider === undefined || ordered.some((entry) => entry.provider === provider)) continue;
			ordered.push({ modelId: candidate.modelId, provider });
		}
		for (const provider of providers) {
			if (ordered.some((entry) => entry.provider === provider)) continue;
			ordered.push({ provider });
		}
		return ordered;
	}
}
