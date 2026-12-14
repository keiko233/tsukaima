import {
	ConversationExecutionLock,
	TanStackConversationHost,
	composeInterjectPrompt,
	modelPortToTextAdapter,
	type ConversationGatePort,
	type FastLaneInterjectInput,
	type FastLaneInterjectResult,
	type ModelPort,
	type TsukaimaPersistenceBundle,
} from "@tsukaima/core";
import type { TsukaimaDatabase } from "@tsukaima/db";
import { MODEL_CAPABILITIES, type PluginModelReasoningLevel } from "@tsukaima/sdk";
import type { TsukaimaConfig } from "../config.ts";
import type { Logger } from "../logging.ts";
import { readRuntimeSettings, type RuntimeSettings } from "../runtime-settings.ts";
import type { AiProviderRegistry } from "../services/ai-provider-registry.ts";
import type { DrizzleContextProvider } from "../services/context-provider.ts";
import { ConversationGateService } from "../services/conversation-gate.ts";
import type { ConversationRunService } from "../services/conversation-runs.ts";
import type { ConversationPolicyService } from "../services/conversation-policy.ts";
import type { NativeDecisionModels } from "../services/decision-models.ts";
import type { ModelRoleResolver } from "../services/model-role-routing.ts";
import type { PluginHost } from "../services/plugin-host.ts";
import type { PromptService } from "../services/prompts.ts";
import type { ReplyDispatcher } from "../services/reply-dispatcher.ts";
import type { ReplyExpectationStore } from "../services/reply-expectations.ts";
import { SidechatService, resolveSidechatTarget } from "../services/sidechat.ts";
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

export async function runFastLaneInterject(
	interjectInput: FastLaneInterjectInput,
	deps: {
		readonly contextProvider: DrizzleContextProvider;
		readonly decisionModels: NativeDecisionModels;
		readonly domainDatabase: () => TsukaimaDatabase | undefined;
		readonly modelRuntime: LifecycleModelRuntime;
		readonly pluginHost: PluginHost;
		readonly runtimeLog: Logger;
		readonly sessionIdForDurableConversation: (durableConversationId: string) => string | undefined;
		readonly socialProfiles: SocialProfileService;
	},
): Promise<FastLaneInterjectResult | undefined> {
	const active = deps.modelRuntime.activeModelTarget();
	const eligible = (
		await deps.pluginHost.listModels({ capability: MODEL_CAPABILITIES.sidechat }).catch(() => [])
	).map((candidate) => ({ modelId: candidate.id, providerId: candidate.providerId }));
	const configured =
		interjectInput.policy.sidechat.interjectModel?.trim() ||
		interjectInput.policy.sidechat.model?.trim();
	const database = deps.domainDatabase();
	const fallback =
		configured !== undefined && configured.length > 0
			? undefined
			: database === undefined
				? undefined
				: (await readRuntimeSettings(database)).sidechatModelId;
	const requested =
		configured !== undefined && configured.length > 0 ? configured : fallback?.trim();
	const target =
		requested === undefined || requested.length === 0 || deps.decisionModels.supports(requested)
			? (active ?? eligible[0])
			: (resolveSidechatTarget(eligible, requested, active) ?? active);
	if (target === undefined) return undefined;

	const sessionId = deps.sessionIdForDurableConversation(interjectInput.conversationId);
	const [personaAnchor, socialProfile] = await Promise.all([
		deps.contextProvider.personaAnchor(interjectInput.conversationId),
		sessionId === undefined
			? Promise.resolve(undefined)
			: deps.socialProfiles.getProfile(sessionId).catch(() => undefined),
	]);
	const prompt = composeInterjectPrompt({
		messageText: interjectInput.messageText,
		personaAnchor,
		recentLines: interjectInput.recentLines,
		...(socialProfile === undefined ? {} : { relationLevel: socialProfile.level }),
		runningTaskSummary: interjectInput.runningRequest,
		...(interjectInput.senderName === undefined ? {} : { senderName: interjectInput.senderName }),
	});
	const controller = new AbortController();
	const timer = setTimeout(
		() => controller.abort(),
		Math.max(100, interjectInput.policy.sidechat.interjectTimeoutMs),
	);
	timer.unref?.();
	try {
		const result = await deps.pluginHost.completeModel(
			{
				maxTokens: interjectInput.policy.sidechat.interjectMaxTokens,
				messages: [
					{ content: prompt.system, role: "system" },
					{ content: prompt.user, role: "user" },
				],
				modelId: target.modelId,
				providerId: target.providerId,
				reasoning: "minimal",
				signal: controller.signal,
			},
			MODEL_CAPABILITIES.sidechat,
		);
		const text = result.text.trim();
		return text.length === 0 ? { handled: false, reason: "empty" } : { handled: true, text };
	} catch (error) {
		deps.runtimeLog.debug("fast-lane interjection failed; falling back to busy handling", {
			conversationId: interjectInput.conversationId,
			error: error instanceof Error ? error.message : String(error),
		});
		return undefined;
	} finally {
		clearTimeout(timer);
	}
}

export function createLifecycleConversationHost(input: {
	readonly aiProviders: AiProviderRegistry;
	readonly channelIngress: LifecycleChannelIngress;
	readonly config: TsukaimaConfig;
	readonly contextProvider: DrizzleContextProvider;
	readonly conversationGateService: ConversationGatePort | undefined;
	readonly conversationPolicy: ConversationPolicyService;
	readonly progressNoticeMs: number | undefined;
	readonly conversationRuns: ConversationRunService;
	readonly decisionModels: NativeDecisionModels;
	readonly domainDatabase: () => TsukaimaDatabase | undefined;
	readonly executionLock: ConversationExecutionLock;
	readonly harnessPersistence: TsukaimaPersistenceBundle | undefined;
	readonly logger: Logger;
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
		contextProvider: input.contextProvider,
		decisionModels: input.decisionModels,
		domainDatabase: input.domainDatabase,
		modelRuntime: input.modelRuntime,
		pluginHost: input.pluginHost,
		policy: input.conversationPolicy,
		readConversationKind: (conversationId) => input.turnAuth.readConversationKind(conversationId),
		replyDispatcher: input.replyDispatcher,
		runtimeLog: input.runtimeLog,
		socialProfiles: input.socialProfiles,
	});
	return new TanStackConversationHost({
		busyArbiter: async (arbiterInput) => input.sidechatService?.decide(arbiterInput),
		checkRepetitionRewrite: (conversationId, replyText) =>
			input.contextProvider.checkRepetitionRewrite(conversationId, replyText),
		contextProvider: input.contextProvider,
		...(input.conversationGateService === undefined
			? {}
			: { conversationGate: input.conversationGateService }),
		executionLock: input.executionLock,
		fastLaneInterjector: (interjectInput) =>
			runFastLaneInterject(interjectInput, {
				contextProvider: input.contextProvider,
				decisionModels: input.decisionModels,
				domainDatabase: input.domainDatabase,
				modelRuntime: input.modelRuntime,
				pluginHost: input.pluginHost,
				runtimeLog: input.runtimeLog,
				sessionIdForDurableConversation: input.sessionIdForDurableConversation,
				socialProfiles: input.socialProfiles,
			}),
		logger: input.logger.child("tsukaima::core::host"),
		model: input.model,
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
		onFastLaneReply: async (reply) => {
			await input.replyDispatcher.handleFastLaneReply(reply);
		},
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
		hasDirectSend: (conversationId) => input.replyDispatcher.hasDirectSendThisTurn(conversationId),
		resolveImage: (part) => input.channelIngress.resolveHostImage(part),
	});
}
