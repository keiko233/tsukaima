import type {
	ChatCompactionRequest,
	ContextPromptProvider,
	TurnContextRequest,
	TurnContextSection,
} from "@tsukaima/core";
import { renderStaticPolicyContext } from "./context/admin-and-policy.ts";
import {
	inspectConversationContext,
	renderStandaloneMemories,
} from "./context/memory-tier-renderer.ts";
import { checkConversationRepetitionRewrite } from "./context/observation-and-social.ts";
import { personaProfile, resolveContextSession } from "./context/session-queries.ts";
import { renderTurnContextSections, summarizeChatCompaction } from "./context/turn-renderer.ts";
import {
	DEFAULT_MEMORY_TOP_K,
	DEFAULT_OBSERVATION_LIMIT,
	DEFAULT_PERSONA_BUDGET_CHARS,
	DEFAULT_TURN_BUDGET_CHARS,
	errorMessage,
	PERSONA_TRUNCATION_NOTE,
	personaText,
	snippet,
	truncateChars,
	type ChatCapabilitySwitches,
	type ContextCompletionRequest,
	type ContextInspectionDetails,
	type ContextMemoryInspectionItem,
	type ContextRuntimeDeps,
	type DrizzleContextProviderOptions,
	type StickerHintsPayload,
	type StickerPolicyState,
} from "./context/types.ts";
import { ConversationPolicyService } from "./conversation-policy.ts";
import { MemoryService } from "./memory-service.ts";

export {
	DEFAULT_PERSONA_BUDGET_CHARS,
	DEFAULT_TURN_BUDGET_CHARS,
	type ChatCapabilitySwitches,
	type ContextCompletionRequest,
	type ContextInspectionDetails,
	type ContextMemoryInspectionItem,
	type DrizzleContextProviderOptions,
	type StickerHintsPayload,
	type StickerPolicyState,
};

/**
 * Resolves system, persona, static policy, and ephemeral turn context (observation window,
 * warm state, hybrid recall, Scoped Memory VFS manifest, cross-session continuity, and social
 * humanization nudges) within character budgets. Every section degrades independently.
 */
export class DrizzleContextProvider implements ContextPromptProvider {
	readonly refreshTurnContext = true;
	readonly #deps: ContextRuntimeDeps;

	constructor(options: DrizzleContextProviderOptions) {
		const turnBudget = options.turnBudgetChars ?? DEFAULT_TURN_BUDGET_CHARS;
		const policyService =
			options.policyService ??
			new ConversationPolicyService({
				database: options.database,
				host: () => undefined,
				logger: options.logger,
			});
		const memoryService =
			options.memoryService ??
			new MemoryService({
				database: options.database,
				logger: options.logger,
				policyService,
			});
		this.#deps = {
			activeModelInputs: options.activeModelInputs,
			activeTasksHint: options.activeTasksHint,
			capabilitySwitches: options.capabilitySwitches,
			completeText: options.completeText,
			database: options.database,
			deviceControlHints: options.deviceControlHints,
			logger: options.logger.child("tsukaima::server::context"),
			mediaGenerationHints: options.mediaGenerationHints,
			mediaUnderstandingHints: options.mediaUnderstandingHints,
			memoryBudget: turnBudget,
			memoryService,
			memoryTopK: options.memoryTopK ?? DEFAULT_MEMORY_TOP_K,
			observationLimit: options.observationLimit ?? DEFAULT_OBSERVATION_LIMIT,
			onebotAdminConfig: options.onebotAdminConfig,
			personaBudget: options.personaBudgetChars ?? DEFAULT_PERSONA_BUDGET_CHARS,
			policyService,
			renderPrompt: options.renderPrompt,
			renderSystem: options.renderSystem,
			resolveAdminCaller: options.resolveAdminCaller,
			skillCatalog: options.skillCatalog,
			stickerCaptions: options.stickerCaptions,
			stickerHints: options.stickerHints,
			stickerPolicy: options.stickerPolicy,
			timeZone: options.timeZone,
			turnBudget,
			usesDecisionModel: options.usesDecisionModel,
			workspaceModelHints: options.workspaceModelHints,
		};
	}

	async renderSystem(durableConversationId: string): Promise<string | undefined> {
		const render = this.#deps.renderSystem;
		if (render === undefined) return undefined;
		try {
			const profile = await personaProfile(this.#deps, durableConversationId);
			if (profile?.behavior.complete) return undefined;
			return await render(durableConversationId);
		} catch (error) {
			this.#deps.logger.warn("system prompt unavailable", { error: errorMessage(error) });
			return undefined;
		}
	}

	async renderPersona(durableConversationId: string): Promise<string | undefined> {
		try {
			const profile = await personaProfile(this.#deps, durableConversationId);
			if (profile === undefined) return undefined;
			const text = personaText(profile.persona);
			if (text === undefined) return undefined;
			const rendered = truncateChars(text, this.#deps.personaBudget, PERSONA_TRUNCATION_NOTE);
			this.#deps.logger.debug("rendered persona context", {
				durableConversationId,
				personaName: profile.persona.name,
				renderedChars: rendered.length,
				truncated: rendered.length < text.length,
			});
			return rendered;
		} catch (error) {
			this.#deps.logger.warn("persona context unavailable", { error: errorMessage(error) });
			return undefined;
		}
	}

	async renderPolicy(durableConversationId: string): Promise<string | undefined> {
		return renderStaticPolicyContext(this.#deps, durableConversationId);
	}

	async renderTurnContext(request: TurnContextRequest): Promise<readonly TurnContextSection[]> {
		return renderTurnContextSections(this.#deps, request);
	}

	async summarizeCompaction(request: ChatCompactionRequest): Promise<string | undefined> {
		return summarizeChatCompaction(this.#deps, request);
	}

	async isChatConversation(durableConversationId: string): Promise<boolean> {
		const database = this.#deps.database();
		if (database === undefined) return false;
		try {
			const session = await resolveContextSession(database, durableConversationId);
			return session !== undefined && session.chatKind !== "workspace";
		} catch (error) {
			this.#deps.logger.warn("conversation kind unavailable", { error: errorMessage(error) });
			return false;
		}
	}

	async renderMemories(durableConversationId: string): Promise<string | undefined> {
		return renderStandaloneMemories(this.#deps, durableConversationId);
	}

	async inspectContext(durableConversationId: string): Promise<ContextInspectionDetails> {
		return inspectConversationContext(this.#deps, durableConversationId);
	}

	async checkRepetitionRewrite(
		durableConversationId: string,
		replyText: string,
	): Promise<
		| {
				readonly matched: readonly string[];
				readonly reason?: "repetition" | "rhythm";
				readonly rewrite: boolean;
		  }
		| undefined
	> {
		return checkConversationRepetitionRewrite(this.#deps, durableConversationId, replyText);
	}

	async personaAnchor(durableConversationId: string): Promise<string> {
		const profile = await personaProfile(this.#deps, durableConversationId).catch(() => undefined);
		if (profile === undefined) return "You are Tsukaima, replying naturally in character.";
		const summary = snippet(profile.persona.summary, 140);
		return summary.length > 0
			? `You are ${profile.persona.name} (${summary}).`
			: `You are ${profile.persona.name}; stay in character.`;
	}
}
