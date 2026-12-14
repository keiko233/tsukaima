import type { ConversationPolicy } from "@tsukaima/contracts";
import {
	composeProgressPrompt,
	pickFallbackProgressText,
	sanitizeProgressDraft,
	type RunProgress,
} from "@tsukaima/core";
import type { TsukaimaDatabase } from "@tsukaima/db";
import { MODEL_CAPABILITIES } from "@tsukaima/sdk";
import type { Logger } from "../logging.ts";
import { readRuntimeSettings } from "../runtime-settings.ts";
import type { DrizzleContextProvider } from "../services/context-provider.ts";
import type { ConversationPolicyService } from "../services/conversation-policy.ts";
import type { NativeDecisionModels } from "../services/decision-models.ts";
import type { PluginHost } from "../services/plugin-host.ts";
import type { ReplyDispatcher } from "../services/reply-dispatcher.ts";
import { resolveSidechatTarget } from "../services/sidechat.ts";
import type { SocialProfileService } from "../services/social-profile.ts";
import type { LifecycleModelRuntime } from "./model-runtime.ts";
import type { TurnAuthTracker } from "./turn-auth-tracker.ts";

/** Default cross-turn cooldown (10 minutes) preventing consecutive turns from spamming check-ins. */
export const DEFAULT_WORKING_PROGRESS_COOLDOWN_MS = 10 * 60_000;
const PROGRESS_COMPOSE_TIMEOUT_MS = 3_500;
const PROGRESS_COMPOSE_MAX_TOKENS = 48;

export interface ConversationProgressState {
	readonly lastTextByConversation: Map<string, string>;
	readonly lastWorkingSentAtMs: Map<string, number>;
	readonly seedByConversation: Map<string, number>;
}

export function createConversationProgressState(): ConversationProgressState {
	return {
		lastTextByConversation: new Map(),
		lastWorkingSentAtMs: new Map(),
		seedByConversation: new Map(),
	};
}

export type ProgressTextComposer = (input: {
	readonly conversationId: string;
	readonly kind: "working" | "delegated";
	readonly policy: ConversationPolicy | undefined;
	readonly runningRequest?: string;
	readonly sessionId?: string;
	readonly toolNames: readonly string[];
}) => Promise<string | undefined>;

export function progressNarration(input: {
	readonly conversationId: string;
	readonly progress: Exclude<RunProgress, { readonly kind: "typing" }>;
	readonly submissionRequestId: string;
	readonly text: string;
	readonly toolNames: readonly string[];
}) {
	const progressId =
		input.progress.kind === "delegated"
			? `delegated:${input.progress.sessionId}`
			: `working:${input.submissionRequestId}`;
	return {
		conversationId: input.conversationId,
		kind: "progress" as const,
		narrationId: `progress:${progressId}`,
		progressKind: input.progress.kind,
		text: input.text,
		toolNames: input.toolNames,
	};
}

export async function composePersonaProgressText(
	input: Parameters<ProgressTextComposer>[0],
	deps: {
		readonly contextProvider: DrizzleContextProvider;
		readonly decisionModels: NativeDecisionModels;
		readonly domainDatabase: () => TsukaimaDatabase | undefined;
		readonly modelRuntime: LifecycleModelRuntime;
		readonly pluginHost: PluginHost;
		readonly runtimeLog: Logger;
		readonly socialProfiles: SocialProfileService;
	},
): Promise<string | undefined> {
	const active = deps.modelRuntime.activeModelTarget();
	const eligible = (
		await deps.pluginHost.listModels({ capability: MODEL_CAPABILITIES.sidechat }).catch(() => [])
	).map((candidate) => ({ modelId: candidate.id, providerId: candidate.providerId }));
	const configured =
		input.policy?.sidechat.interjectModel?.trim() || input.policy?.sidechat.model?.trim();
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

	const [personaAnchor, socialProfile] = await Promise.all([
		deps.contextProvider.personaAnchor(input.conversationId),
		input.sessionId === undefined
			? Promise.resolve(undefined)
			: deps.socialProfiles.getProfile(input.sessionId).catch(() => undefined),
	]);
	const prompt = composeProgressPrompt({
		kind: input.kind,
		personaAnchor,
		...(socialProfile === undefined ? {} : { relationLevel: socialProfile.level }),
		...(input.runningRequest === undefined ? {} : { runningRequest: input.runningRequest }),
		toolNames: input.toolNames,
	});
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), PROGRESS_COMPOSE_TIMEOUT_MS);
	timer.unref?.();
	try {
		const result = await deps.pluginHost.completeModel(
			{
				maxTokens: PROGRESS_COMPOSE_MAX_TOKENS,
				messages: [
					{ content: prompt.system, role: "system" },
					{ content: prompt.user, role: "user" },
				],
				modelId: target.modelId,
				providerId: target.providerId,
				reasoning: "minimal",
				signal: controller.signal,
				temperature: 0.7,
			},
			MODEL_CAPABILITIES.sidechat,
		);
		return sanitizeProgressDraft(result.text);
	} catch (error) {
		deps.runtimeLog.debug("persona progress composition failed; using natural fallback", {
			conversationId: input.conversationId,
			error: error instanceof Error ? error.message : String(error),
			progressKind: input.kind,
		});
		return undefined;
	} finally {
		clearTimeout(timer);
	}
}

export async function deliverConversationProgress(input: {
	readonly composeText?: ProgressTextComposer;
	readonly conversationId: string;
	readonly isStillPending?: () => boolean;
	readonly now?: () => number;
	readonly policy: ConversationPolicyService;
	readonly progress: RunProgress;
	readonly readConversationKind: TurnAuthTracker["readConversationKind"];
	readonly replyDispatcher: ReplyDispatcher;
	readonly runningRequest?: string;
	readonly runtimeLog: Logger;
	readonly state?: ConversationProgressState;
	readonly submissionRequestId: string;
	readonly toolNames: readonly string[];
	readonly workingCooldownMs?: number;
}): Promise<boolean> {
	const kind = await input.readConversationKind(input.conversationId);
	if (kind !== "private" && kind !== "group") return false;
	if (input.replyDispatcher.hasVisibleOutputThisTurn(input.conversationId)) return false;
	if (input.progress.kind !== "delegated" && input.isStillPending?.() === false) return false;

	if (input.progress.kind === "typing") {
		if (kind !== "private") return false;
		return input.replyDispatcher.pulseTyping(input.conversationId);
	}

	const now = input.now ?? Date.now;
	const cooldownMs = input.workingCooldownMs ?? DEFAULT_WORKING_PROGRESS_COOLDOWN_MS;
	const sessionId = await input.replyDispatcher.sessionIdFor(input.conversationId);
	let effectivePolicy: ConversationPolicy | undefined;

	if (input.progress.kind === "working") {
		if (input.replyDispatcher.hasWorkingProgressThisTurn(input.conversationId)) return false;
		// Never blurt out a synthetic working notice in a group chat during pure thinking
		// before any visible tool has run — the model may still decide to lurk.
		if (kind === "group" && !input.progress.hasNonSilentTool) return false;
		if (sessionId === undefined) return false;
		effectivePolicy = await input.policy.effectivePolicy(sessionId);
		if (!effectivePolicy.pacing.narrationEnabled) return false;
		const lastSentAt = input.state?.lastWorkingSentAtMs.get(input.conversationId);
		if (lastSentAt !== undefined && now() - lastSentAt < cooldownMs) {
			if (kind === "private") {
				await input.replyDispatcher.pulseTyping(input.conversationId);
			}
			return false;
		}
	} else if (sessionId !== undefined) {
		effectivePolicy = await input.policy.effectivePolicy(sessionId).catch(() => undefined);
	}

	const composed = await input.composeText?.({
		conversationId: input.conversationId,
		kind: input.progress.kind,
		policy: effectivePolicy,
		...(input.runningRequest === undefined ? {} : { runningRequest: input.runningRequest }),
		...(sessionId === undefined ? {} : { sessionId }),
		toolNames: input.toolNames,
	});

	// Re-check after async composition so a late-arriving progress notice never races ahead of
	// or trails behind real visible output that started while composing.
	if (input.replyDispatcher.hasVisibleOutputThisTurn(input.conversationId)) return false;
	if (input.progress.kind === "working") {
		if (input.isStillPending?.() === false) return false;
		if (input.replyDispatcher.hasWorkingProgressThisTurn(input.conversationId)) return false;
	}

	const nextSeed = (input.state?.seedByConversation.get(input.conversationId) ?? 0) + 1;
	const previousText = input.state?.lastTextByConversation.get(input.conversationId);
	const text =
		composed ??
		pickFallbackProgressText({
			kind: input.progress.kind,
			...(previousText === undefined ? {} : { previousText }),
			...(input.runningRequest === undefined ? {} : { runningRequest: input.runningRequest }),
			seed: nextSeed,
		});

	try {
		const outcome = await input.replyDispatcher.handleNarration(
			progressNarration({
				conversationId: input.conversationId,
				progress: input.progress,
				submissionRequestId: input.submissionRequestId,
				text,
				toolNames: input.toolNames,
			}),
		);
		if (outcome?.deliveryStatus === "sent") {
			input.state?.seedByConversation.set(input.conversationId, nextSeed);
			input.state?.lastTextByConversation.set(input.conversationId, text);
			if (input.progress.kind === "working") {
				input.state?.lastWorkingSentAtMs.set(input.conversationId, now());
			}
			return true;
		}
		return false;
	} catch (error) {
		input.runtimeLog.warn("progress delivery failed", {
			conversationId: input.conversationId,
			error: error instanceof Error ? error.message : String(error),
			progressKind: input.progress.kind,
		});
		return false;
	}
}

export function createConversationProgressCoordinator(deps: {
	readonly contextProvider: DrizzleContextProvider;
	readonly decisionModels: NativeDecisionModels;
	readonly domainDatabase: () => TsukaimaDatabase | undefined;
	readonly modelRuntime: LifecycleModelRuntime;
	readonly now?: () => number;
	readonly pluginHost: PluginHost;
	readonly policy: ConversationPolicyService;
	readonly readConversationKind: TurnAuthTracker["readConversationKind"];
	readonly replyDispatcher: ReplyDispatcher;
	readonly runtimeLog: Logger;
	readonly socialProfiles: SocialProfileService;
	readonly workingCooldownMs?: number;
}) {
	const state = createConversationProgressState();
	const composeText: ProgressTextComposer = (composeInput) =>
		composePersonaProgressText(composeInput, deps);
	return {
		deliver(event: {
			readonly conversationId: string;
			readonly isStillPending?: () => boolean;
			readonly progress: RunProgress;
			readonly runningRequest?: string;
			readonly submissionRequestId: string;
			readonly toolNames: readonly string[];
		}): Promise<boolean> {
			return deliverConversationProgress({
				...event,
				composeText,
				...(deps.now === undefined ? {} : { now: deps.now }),
				policy: deps.policy,
				readConversationKind: deps.readConversationKind,
				replyDispatcher: deps.replyDispatcher,
				runtimeLog: deps.runtimeLog,
				state,
				...(deps.workingCooldownMs === undefined
					? {}
					: { workingCooldownMs: deps.workingCooldownMs }),
			});
		},
		state,
	};
}
