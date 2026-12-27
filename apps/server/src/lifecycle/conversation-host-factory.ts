import {
	ConversationExecutionLock,
	TanStackConversationHost,
	computeRuntimeCapabilitySnapshot,
	hashToolSignature,
	modelPortToTextAdapter,
	type ConversationGatePort,
	type ModelPort,
	type TsukaimaPersistenceBundle,
} from "@tsukaima/core";
import { skillsSnapshotSchema } from "@tsukaima/contracts";
import type { TsukaimaDatabase } from "@tsukaima/db";
import { MODEL_CAPABILITIES, type PluginModelReasoningLevel } from "@tsukaima/sdk";
import type { TsukaimaConfig } from "../config.ts";
import type { Logger } from "../logging.ts";
import { readRuntimeSettings, type RuntimeSettings } from "../runtime-settings.ts";
import { runtimeVersion } from "../version.ts";
import type { AiProviderRegistry } from "../services/ai-provider-registry.ts";
import type { DrizzleContextProvider } from "../services/context-provider.ts";
import { ConversationGateService } from "../services/conversation-gate.ts";
import type { ConversationRunService } from "../services/conversation-runs.ts";
import type { ConversationPolicyService } from "../services/conversation-policy.ts";
import type { NativeDecisionModels } from "../services/decision-models.ts";
import type { HookBus } from "../services/hook-bus.ts";
import type { ModelRoleResolver } from "../services/model-role-routing.ts";
import type { PluginHost } from "../services/plugin-host.ts";
import type { PromptService } from "../services/prompts.ts";
import type { ReplyDispatcher } from "../services/reply-dispatcher.ts";
import type { ReplyExpectationStore } from "../services/reply-expectations.ts";
import { SidechatService } from "../services/sidechat.ts";
import type { SocialProfileService } from "../services/social-profile.ts";
import type { ToolCompressionService } from "../services/tool-compression.ts";
import { isDirectSendToolName } from "../services/tool-names.ts";
import type { LifecycleChannelIngress } from "./channel-ingress.ts";
import type { LifecycleModelRuntime } from "./model-runtime.ts";
import { createConversationProgressCoordinator } from "./conversation-progress.ts";
import type { TurnAuthTracker } from "./turn-auth-tracker.ts";

export function createSidechatAndGateServices(input: {
	readonly conversationGateOverride: ConversationGatePort | undefined;
	readonly decisionModels: NativeDecisionModels;
	readonly domainDatabase: () => TsukaimaDatabase | undefined;
	readonly logger: Logger;
	readonly model: ModelPort;
	readonly modelRoleResolver: ModelRoleResolver;
	readonly modelRuntime: LifecycleModelRuntime;
	readonly pluginHost: PluginHost;
	readonly prompts: PromptService;
	readonly runtimeLog: Logger;
	readonly settings: RuntimeSettings;
}): {
	readonly conversationGateService: ConversationGatePort;
	readonly sidechatService: SidechatService;
} {
	const sidechatModels = {
		active: () => input.modelRuntime.activeModelTarget(),
		eligible: async () => {
			const [sidechat, decision] = await Promise.all([
				input.pluginHost.listModels({ capability: MODEL_CAPABILITIES.sidechat }),
				input.pluginHost.listModels({ capability: MODEL_CAPABILITIES.decisionChoice }),
			]);
			const seen = new Set<string>();
			const combined: { modelId: string; providerId: string }[] = [];
			for (const candidate of [...decision, ...sidechat]) {
				const key = `${candidate.providerId}:${candidate.id}`;
				if (seen.has(key)) continue;
				seen.add(key);
				combined.push({ modelId: candidate.id, providerId: candidate.providerId });
			}
			return combined;
		},
		decideChoice: async (request: Parameters<PluginHost["decideChoiceModel"]>[0]) =>
			await input.pluginHost.decideChoiceModel(request, MODEL_CAPABILITIES.sidechat),
		eligibleDecision: async () =>
			(await input.pluginHost.listModels({ capability: MODEL_CAPABILITIES.decisionChoice })).map(
				(candidate) => ({ modelId: candidate.id, providerId: candidate.providerId }),
			),
		complete: async (
			target: { readonly modelId: string; readonly providerId: string },
			prompt: string,
			options: {
				readonly maxTokens: number;
				readonly reasoning?: PluginModelReasoningLevel;
				readonly signal: AbortSignal;
				readonly temperature: number;
			},
		) => {
			const result = await input.pluginHost.completeModel(
				{
					maxTokens: options.maxTokens,
					messages: [{ content: prompt, role: "user" }],
					modelId: target.modelId,
					providerId: target.providerId,
					...(options.reasoning === undefined ? {} : { reasoning: options.reasoning }),
					signal: options.signal,
					temperature: options.temperature,
				},
				MODEL_CAPABILITIES.sidechat,
			);
			return result.text;
		},
	};

	const sidechatService = new SidechatService({
		decisionModels: input.decisionModels,
		prompt: () => input.prompts.render("sidechat"),
		defaultModelId: async () => {
			const database = input.domainDatabase();
			if (database === undefined) return undefined;
			const configured = (await readRuntimeSettings(database)).sidechatModelId;
			if (configured !== undefined) return configured;
			const policy = input.modelRoleResolver.policyCandidates(MODEL_CAPABILITIES.sidechat)[0];
			return policy === undefined ? undefined : `${policy.providerId}:${policy.modelId}`;
		},
		logger: input.logger,
		models: sidechatModels,
	});

	const conversationGateService =
		input.conversationGateOverride ??
		new ConversationGateService({
			decisionModels: input.decisionModels,
			defaultModelId: async () => {
				const database = input.domainDatabase();
				if (database === undefined) return undefined;
				const current = await readRuntimeSettings(database);
				const configured = current.gateModelId ?? current.sidechatModelId;
				if (configured !== undefined) return configured;
				const policy =
					input.modelRoleResolver.policyCandidates(MODEL_CAPABILITIES.decisionChoice)[0] ??
					input.modelRoleResolver.policyCandidates(MODEL_CAPABILITIES.sidechat)[0];
				return policy === undefined ? undefined : `${policy.providerId}:${policy.modelId}`;
			},
			logger: input.logger,
			models: sidechatModels,
		});

	if (input.settings.sidechatModelId === undefined) {
		input.runtimeLog.info("sidechat model is not configured; using the active model", {
			modelId: input.model.modelId,
		});
	}

	return { conversationGateService, sidechatService };
}

export function createLifecycleConversationHost(input: {
	readonly aiProviders: AiProviderRegistry;
	readonly channelIngress: LifecycleChannelIngress;
	readonly config: TsukaimaConfig;
	readonly contextProvider: DrizzleContextProvider;
	readonly conversationGateService: ConversationGatePort | undefined;
	readonly conversationPolicy: ConversationPolicyService;
	readonly consumeGoalNudge?: ((conversationId: string) => string | undefined) | undefined;
	readonly progressNoticeMs: number | undefined;
	readonly conversationRuns: ConversationRunService;
	readonly decisionModels: NativeDecisionModels;
	readonly domainDatabase: () => TsukaimaDatabase | undefined;
	readonly executionLock: ConversationExecutionLock;
	readonly harnessPersistence: TsukaimaPersistenceBundle | undefined;
	readonly hooks: HookBus;
	readonly logger: Logger;
	readonly memory?: import("../services/memory-service.ts").MemoryService | undefined;
	readonly model: ModelPort;
	readonly modelOverride: ModelPort | undefined;
	readonly modelRuntime: LifecycleModelRuntime;
	readonly pluginHost: PluginHost;
	readonly replyDispatcher: ReplyDispatcher;
	readonly replyExpectations: ReplyExpectationStore;
	readonly runtimeLog: Logger;
	readonly sessionIdForDurableConversation: (durableConversationId: string) => string | undefined;
	readonly sidechatService: SidechatService | undefined;
	readonly socialProfiles: SocialProfileService;
	readonly toolCompression: ToolCompressionService;
	readonly turnAuth: TurnAuthTracker;
}): TanStackConversationHost {
	const progressCoordinator = createConversationProgressCoordinator({
		readConversationKind: (conversationId) => input.turnAuth.readConversationKind(conversationId),
		replyDispatcher: input.replyDispatcher,
	});
	return new TanStackConversationHost({
		busyArbiter: async (arbiterInput) => input.sidechatService?.decide(arbiterInput),
		checkRepetitionRewrite: (conversationId, replyText) =>
			input.contextProvider.checkRepetitionRewrite(conversationId, replyText),
		contextProvider: input.contextProvider,
		getRuntimeCapabilitySnapshot: async () => {
			const tools = input.pluginHost.tools();
			const toolDigests: Record<string, string> = {};
			let hasDeviceControl = false;
			let hasGoalSurface = false;
			for (const tool of tools) {
				const key = tool.modelName ?? tool.name;
				toolDigests[key] = hashToolSignature({
					description: tool.description,
					name: key,
					parameters: tool.parameters,
				});
				if (key.startsWith("device_")) hasDeviceControl = true;
				if (key === "goal_start") hasGoalSurface = true;
			}
			const skillDigests: Record<string, string> = {};
			if (input.pluginHost.context("skills") !== undefined) {
				try {
					const raw = await input.pluginHost.invokeRpc("skills.snapshot", {});
					const parsed = skillsSnapshotSchema.safeParse(raw);
					if (parsed.success) {
						for (const skill of parsed.data.skills) {
							if (skill.enabled) skillDigests[skill.name] = skill.fingerprint;
						}
					}
				} catch {}
			}
			return computeRuntimeCapabilitySnapshot({
				appVersion: runtimeVersion(),
				capabilityFlags: {
					deviceControl: hasDeviceControl,
					goalSurface: hasGoalSurface,
				},
				skillDigests,
				toolDigests,
			});
		},
		...(input.conversationGateService === undefined
			? {}
			: { conversationGate: input.conversationGateService }),
		consumeGoalNudge: input.consumeGoalNudge,
		...(input.memory === undefined ? {} : { episodeStore: input.memory.episodeStorePort() }),
		executionLock: input.executionLock,
		logger: input.logger.child("tsukaima::core::host"),
		model: input.model,
		hostOptions: {
			lifecycle: { retention: { keepLogRecords: "since-snapshot" } },
		},
		...(input.harnessPersistence === undefined
			? {}
			: { persistence: input.harnessPersistence.persistence }),
		...(input.progressNoticeMs === undefined ? {} : { progressNoticeMs: input.progressNoticeMs }),
		...(input.modelOverride !== undefined
			? {}
			: {
					resolveAdapter: async (adapterInput) => {
						const builtIn = await input.aiProviders.resolveAdapter(adapterInput);
						if (builtIn !== undefined) return builtIn;
						const port = await input.modelRuntime.workspaceModelPort(adapterInput.providerId);
						const adapter = modelPortToTextAdapter(
							port,
							{ modelId: adapterInput.modelId, providerId: adapterInput.providerId },
							adapterInput.thinking === undefined ? undefined : { thinking: adapterInput.thinking },
						);
						const found = port.models.getModel(adapterInput.providerId, adapterInput.modelId);
						return {
							adapter,
							...(found?.contextWindow === undefined ? {} : { contextWindow: found.contextWindow }),
							...(found?.maxTokens === undefined ? {} : { maxOutputTokens: found.maxTokens }),
							modelId: adapterInput.modelId,
							providerId: adapterInput.providerId,
							supportsReasoning: found?.reasoning ?? false,
						};
					},
				}),
		timeZone: input.config.timeZone,
		resolveFallbackModelRef: (ref) => input.modelRuntime.resolveSyncAcpModelRef(ref),
		resolveToolDescription: (tool) => input.toolCompression.resolveDescription(tool),
		onActivityEvent: (event) => input.channelIngress.forwardActivityEvent(event),
		onAnswer: async (answer) => {
			await input.replyDispatcher.handleAnswer(answer);
		},
		onBackgroundTurnAdmitted: async (turn) => {
			const sessionId = input.sessionIdForDurableConversation(turn.conversationId);
			if (sessionId === undefined) return;
			await input.replyExpectations.expect({
				conversationId: sessionId,
				kind: "background",
				...(turn.origin?.followUpKind === undefined
					? {}
					: { sourceFollowUpKind: turn.origin.followUpKind }),
				...(turn.origin?.pluginId === undefined ? {} : { sourcePluginId: turn.origin.pluginId }),
				...(turn.origin?.sourceTaskId === undefined
					? {}
					: { sourceTaskId: turn.origin.sourceTaskId }),
				submissionRequestId: turn.submissionRequestId,
			});
			if (turn.midRun !== true) input.replyDispatcher.beginTurn(turn.conversationId);
			input.turnAuth.noteTurnSender(turn);
		},
		onTurnAdmitted: async (turn) => {
			const sessionId = input.sessionIdForDurableConversation(turn.conversationId);
			if (sessionId === undefined) return;
			await input.replyExpectations.expect({
				conversationId: sessionId,
				kind: "chat",
				submissionRequestId: turn.submissionRequestId,
			});
			if (turn.midRun !== true) input.replyDispatcher.beginTurn(turn.conversationId);
			input.turnAuth.noteTurnSender(turn);
		},
		onSubmissionResumed: ({ conversationId, placed, requestId }) => {
			const hasBinding = input.turnAuth.hasConversationBinding(conversationId);
			input.turnAuth.noteTurnSender({
				conversationId,
				submissionRequestId: requestId,
				whenBusy: placed && hasBinding ? "steer" : "follow-up",
			});
		},
		onSubmissionSettled: (event) => {
			input.turnAuth.settleTurnSender(
				event.conversationId,
				event.submissionRequestId,
				event.preserveReplyState === true,
			);
			if (event.joined !== true) return;
			const sessionId = input.sessionIdForDurableConversation(event.conversationId);
			if (sessionId === undefined) return;
			void input.replyExpectations
				.settle({
					conversationId: sessionId,
					detail: "joined_primary_turn",
					state: "suppressed",
					submissionRequestId: event.submissionRequestId,
				})
				.catch((error: unknown) => {
					input.runtimeLog.warn("joined reply expectation could not be settled", {
						conversationId: event.conversationId,
						error: error instanceof Error ? error.message : String(error),
						submissionRequestId: event.submissionRequestId,
					});
				});
		},
		onTurnUnanswered: async (event) => {
			if (event.kind !== "chat" || event.cancelled) return;
			const sessionId = input.sessionIdForDurableConversation(event.conversationId);
			if (sessionId === undefined) return;
			const expectation = await input.replyExpectations.get(sessionId, event.submissionRequestId);
			if (expectation !== undefined && expectation.kind !== "chat") return;
			await input.replyDispatcher.handleTurnFailure(event);
		},
		onProgress: (event) => progressCoordinator.deliver(event),
		onLiveRun: (state) => {
			input.channelIngress.forwardLiveRun(state);
		},
		onQueueChanged: (durableConversationId) => {
			const sessionId = input.sessionIdForDurableConversation(durableConversationId);
			if (sessionId !== undefined) {
				input.hooks.emitDetached("queue.changed", { sessionId });
			}
		},
		onRunInterrupted: async ({ conversationId }) => {
			const sessionId = input.sessionIdForDurableConversation(conversationId);
			if (sessionId === undefined) return;
			await input.conversationRuns.interruptActiveRun(sessionId);
		},
		onNarration: (narration) => {
			void input.replyDispatcher.handleNarration(narration).catch((error: unknown) => {
				input.runtimeLog.warn("narration delivery failed", {
					conversationId: narration.conversationId,
					error: error instanceof Error ? error.message : String(error),
					narrationId: narration.narrationId,
				});
			});
		},
		readConversationKind: (durableConversationId) =>
			input.turnAuth.readConversationKind(durableConversationId),
		isDirectSendTool: (toolName) =>
			isDirectSendToolName(input.pluginHost.resolveModelToolName(toolName) ?? toolName),
		isSilentBackgroundTool: (toolName) => input.pluginHost.isSilentBackgroundTool(toolName),
		hasDirectSend: (conversationId) => input.replyDispatcher.hasDirectSendThisTurn(conversationId),
		resolveImage: (part) => input.channelIngress.resolveHostImage(part),
	});
}
