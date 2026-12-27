import { and, desc, eq } from "drizzle-orm";
import { compact, uniq } from "es-toolkit";
import {
	detectOverusedPhrases,
	detectRigidRhythm,
	formatLocalDateTime,
	TURN_MEMORIES_KEY,
	type ChatCompactionRequest,
	type TurnContextRequest,
	type TurnContextSection,
} from "@tsukaima/core";
import { SKILLS_TURN_CONTEXT_MAX_CHARS } from "@tsukaima/contracts";
import { messages } from "@tsukaima/db";
import { DEFAULT_PERSONA_BEHAVIOR, type PersonaBehavior } from "../conversation-policy.ts";
import {
	buildAdminCapabilitiesText,
	buildOneBotAdminText,
	resolveOneBotAdmins,
} from "./admin-and-policy.ts";
import {
	collectContextMemories,
	formatMemoryContext,
	hasNonEmptyCollectedMemories,
	type CollectedContextMemories,
} from "./memory-tier-renderer.ts";
import {
	renderCrossSessionContext,
	renderObservationWindow,
	renderParticipationGuidance,
	renderQaConsistency,
	renderStickerHintsSection,
} from "./observation-and-social.ts";
import {
	currentSpeaker,
	personaProfile,
	recentOutboundReplies,
	resolveContextSession,
} from "./session-queries.ts";
import {
	COMPACTION_MAX_TOKENS,
	errorMessage,
	LIVE_REPLY_GUIDE,
	MEDIA_UNDERSTANDING_LOOKBACK_MESSAGES,
	parseParts,
	timeZoneOptions,
	type ContextRuntimeDeps,
	type PlatformSpeaker,
	type ResolvedContextSession,
	type RunSpeakers,
} from "./types.ts";

export const MIN_L0_MEMORY_FLOOR_CHARS = 1_600;
const FULL_FLOOR_BUDGET_THRESHOLD = 4_500;
const PROPORTIONAL_L0_FLOOR_RATIO = 0.35;

export function resolveL0MemoryFloorChars(totalBudget: number, hasMemoryContent: boolean): number {
	if (!hasMemoryContent || totalBudget <= 0) return 0;
	if (totalBudget >= FULL_FLOOR_BUDGET_THRESHOLD) return MIN_L0_MEMORY_FLOOR_CHARS;
	return Math.floor(totalBudget * PROPORTIONAL_L0_FLOOR_RATIO);
}

export function computeObservationBudget(totalBudget: number, hasMemoryContent: boolean): number {
	if (totalBudget <= 0) return 0;
	const maxShare = Math.floor(totalBudget * 0.75);
	const floor = resolveL0MemoryFloorChars(totalBudget, hasMemoryContent);
	return Math.min(maxShare, Math.max(0, totalBudget - floor));
}

export async function renderTurnContextSections(
	deps: ContextRuntimeDeps,
	request: TurnContextRequest,
): Promise<readonly TurnContextSection[]> {
	const database = deps.database();
	if (database === undefined) return [];
	let session: ResolvedContextSession | undefined;
	let behavior: PersonaBehavior = DEFAULT_PERSONA_BEHAVIOR;
	try {
		session = await resolveContextSession(database, request.conversationId);
		behavior = (await personaProfile(deps, request.conversationId))?.behavior ?? behavior;
	} catch (error) {
		deps.logger.warn("turn context session unavailable", { error: errorMessage(error) });
	}
	const chat = session !== undefined && session.chatKind !== "workspace";
	// Goals keep memory recall, the runtime clock and capability hints, but never social reply
	// sections (speaker/admin guidance, participation, cross-session, stickers, live replies).
	const socialChat = chat && session?.chatKind !== "goal";
	const chatHistory =
		session?.chatKind === "group" ||
		session?.chatKind === "private" ||
		session?.chatKind === "webui";

	const clock =
		chat && behavior.includeRuntimeContext
			? `Local time: ${formatLocalDateTime(request.nowMs, {
					...timeZoneOptions(deps.timeZone),
					includeZone: true,
				})}`
			: undefined;
	let isAdminCaller = session?.chatKind === "workspace";
	let adminCapabilities: string | undefined;
	let isVerifiedChatAdmin = false;
	if (chat && deps.resolveAdminCaller !== undefined) {
		try {
			if (await deps.resolveAdminCaller(request.conversationId)) {
				isAdminCaller = true;
				isVerifiedChatAdmin = true;
			}
		} catch (error) {
			deps.logger.warn("admin caller check unavailable", { error: errorMessage(error) });
		}
	}
	const hooks = compact(
		uniq(
			request.triggers
				.map((trigger) => trigger.promptHooks?.trim())
				.filter((value): value is string => value !== undefined && value.length > 0),
		),
	).join("\n\n");
	const soft =
		request.triggers.length > 0 &&
		request.triggers.every((trigger) => trigger.classification === "soft");
	const cue = soft
		? request.triggers.findLast((trigger) => trigger.cue !== undefined)?.cue
		: undefined;

	let collectedMemories: CollectedContextMemories | undefined;
	if (chat && session !== undefined) {
		try {
			collectedMemories = await collectContextMemories(
				deps,
				request.conversationId,
				session,
				request.inputs,
			);
		} catch (error) {
			deps.logger.warn("memory context unavailable", { error: errorMessage(error) });
		}
	}
	const hasMemoryContent = hasNonEmptyCollectedMemories(collectedMemories);

	let remaining = deps.turnBudget;
	let observation: string | undefined;
	let observationSenders: readonly PlatformSpeaker[] = [];
	if (chatHistory && session !== undefined) {
		try {
			const ownInputs = new Set<string>();
			for (const input of request.inputs ?? []) {
				if (input.envelopeId !== undefined) ownInputs.add(input.envelopeId);
				if (input.platformMessageId !== undefined) ownInputs.add(input.platformMessageId);
			}
			for (const envelopeId of request.nativeEnvelopeIds ?? []) ownInputs.add(envelopeId);
			const obsBudget = computeObservationBudget(remaining, hasMemoryContent);
			const window = await renderObservationWindow(deps, database, session, obsBudget, ownInputs);
			observation = window.text;
			observationSenders = window.recentSenders;
			remaining -= observation?.length ?? 0;
		} catch (error) {
			deps.logger.warn("observation window unavailable", { error: errorMessage(error) });
		}
	}
	let speaker: RunSpeakers | undefined;
	if (socialChat && session !== undefined) {
		try {
			speaker = await currentSpeaker(database, session.sessionId, request);
		} catch (error) {
			deps.logger.warn("current speaker unavailable", { error: errorMessage(error) });
		}
	}
	let onebotAdmin: string | undefined;
	if (socialChat && session !== undefined) {
		const onebotAdmins = await resolveOneBotAdmins(deps, session);
		if (onebotAdmins.length > 0) {
			const adminSet = new Set(onebotAdmins);
			const turnSpeakers = speaker?.platformSpeakers ?? [];
			const currentAdmins = turnSpeakers.filter((entry) => adminSet.has(entry.platformId));
			const hasNonAdminInTurn = turnSpeakers.some((entry) => !adminSet.has(entry.platformId));
			if (
				currentAdmins.length === 0 &&
				session.chatKind === "private" &&
				session.platformConversationId !== null &&
				adminSet.has(session.platformConversationId) &&
				(isVerifiedChatAdmin ||
					(deps.resolveAdminCaller === undefined && request.inputs.length > 0))
			) {
				currentAdmins.push({ platformId: session.platformConversationId });
			}
			onebotAdmin = buildOneBotAdminText({
				currentAdmins,
				hasNonAdminInTurn,
				isVerifiedChatAdmin,
				recentAdmins: observationSenders.filter((entry) => adminSet.has(entry.platformId)),
			});
		}
	}
	let recalled: string | undefined;
	if (chat && session !== undefined && remaining > 0 && collectedMemories?.enabled === true) {
		try {
			recalled = formatMemoryContext(
				deps,
				{
					directives: collectedMemories.directives,
					notebookManifest: collectedMemories.notebookManifest,
					ranked: collectedMemories.longTerm,
					vfsDocs: collectedMemories.vfsDocs,
					warm: collectedMemories.warm?.state,
				},
				remaining,
				speaker?.speakers.flatMap((entry) =>
					entry.name === undefined ? [entry.userId] : [entry.userId, entry.name],
				) ?? [],
			);
			remaining -= recalled?.length ?? 0;
		} catch (error) {
			deps.logger.warn("memory context unavailable", { error: errorMessage(error) });
		}
	}

	let stickerHints: string | undefined;
	if (socialChat) {
		const renderedStickers = await renderStickerHintsSection(deps, remaining);
		stickerHints = renderedStickers.text;
		remaining -= renderedStickers.consumedChars;
	}

	let skillCatalog: string | undefined;
	let mediaUnderstanding: string | undefined;
	if (socialChat && session !== undefined && deps.mediaUnderstandingHints !== undefined) {
		try {
			const rows = await database
				.select({ partsJson: messages.partsJson })
				.from(messages)
				.where(
					and(eq(messages.conversationId, session.sessionId), eq(messages.direction, "inbound")),
				)
				.orderBy(desc(messages.occurredAt))
				.limit(MEDIA_UNDERSTANDING_LOOKBACK_MESSAGES);
			const parts = rows.flatMap((row) => parseParts(row.partsJson));
			mediaUnderstanding = await deps.mediaUnderstandingHints({
				modelInputs: await deps.activeModelInputs?.(),
				parts,
			});
		} catch (error) {
			deps.logger.debug("media understanding hints unavailable", {
				error: errorMessage(error),
			});
		}
	}
	if (deps.skillCatalog !== undefined) {
		try {
			const surface = session?.chatKind === "workspace" ? "workspace" : "chat";
			const rendered = await deps.skillCatalog(surface, isAdminCaller);
			if (rendered !== undefined && rendered.trim().length > 0) {
				skillCatalog =
					rendered.length > SKILLS_TURN_CONTEXT_MAX_CHARS
						? rendered.slice(0, SKILLS_TURN_CONTEXT_MAX_CHARS)
						: rendered;
			}
		} catch (error) {
			deps.logger.debug("skill catalog unavailable", { error: errorMessage(error) });
		}
	}

	let crossSession: string | undefined;
	let consistency: string | undefined;
	let styleAvoid: string | undefined;
	let rhythmNudge: string | undefined;
	let participation: string | undefined;
	let mediaGeneration: string | undefined;
	let workspaceModels: string | undefined;
	let deviceControl: string | undefined;
	if (chat && session !== undefined) {
		try {
			const [policy, switches] = await Promise.all([
				deps.policyService.effectivePolicy(session.sessionId),
				deps.capabilitySwitches === undefined
					? Promise.resolve(undefined)
					: deps.capabilitySwitches().catch(() => undefined),
			]);
			if (socialChat && isVerifiedChatAdmin && behavior.includeRuntimeContext) {
				adminCapabilities = buildAdminCapabilitiesText({
					allowPromptTools: switches?.promptAgentAccess !== false,
					allowWorkspaceSpawn:
						session.chatKind === "webui" || policy.workspaceDelegationEnabled === true,
				});
			}
			if (behavior.includeRuntimeContext && deps.mediaGenerationHints !== undefined) {
				mediaGeneration = await deps.mediaGenerationHints().catch(() => undefined);
			}
			if (behavior.includeRuntimeContext && deps.deviceControlHints !== undefined) {
				deviceControl = await deps.deviceControlHints().catch(() => undefined);
			}
			if (
				behavior.includeRuntimeContext &&
				deps.workspaceModelHints !== undefined &&
				(session.chatKind === "webui" ||
					policy.sandboxWorkspaceEnabled === true ||
					(isAdminCaller && policy.workspaceDelegationEnabled === true))
			) {
				workspaceModels = await deps.workspaceModelHints();
			}
			const decisionGated =
				session.chatKind === "group" &&
				policy.gate.enabled &&
				policy.gate.undirectedGroupReply &&
				deps.usesDecisionModel !== undefined &&
				(await deps.usesDecisionModel(policy.gate).catch(() => false));
			participation = socialChat
				? await renderParticipationGuidance(database, session, policy, request, soft, decisionGated)
				: undefined;
			if (speaker !== undefined && remaining > 0 && policy.memoryEnabled) {
				crossSession = await renderCrossSessionContext(
					deps,
					database,
					session,
					policy,
					speaker,
					request.nowMs,
					remaining,
				);
				remaining -= crossSession?.length ?? 0;
				if (policy.memoryConsolidation.qaRecallEnabled && remaining > 0) {
					consistency = await renderQaConsistency(deps, session.sessionId, speaker.text, remaining);
				}
			}
			if (
				socialChat &&
				(policy.humanization.antiRepetitionEnabled || policy.humanization.rhythmVarietyEnabled)
			) {
				const replyWindow = Math.max(
					policy.humanization.antiRepetitionWindow,
					policy.humanization.rhythmWindow,
				);
				const sessionIds = await deps.memoryService.chatSessionIds(session.sessionId);
				const botReplies = await recentOutboundReplies(database, sessionIds, replyWindow);
				if (policy.humanization.antiRepetitionEnabled) {
					const report = detectOverusedPhrases(
						botReplies.slice(-policy.humanization.antiRepetitionWindow),
						{ threshold: policy.humanization.antiRepetitionThreshold },
					);
					styleAvoid = report.avoidListText;
				}
				if (policy.humanization.rhythmVarietyEnabled) {
					const rhythm = detectRigidRhythm(botReplies, {
						window: policy.humanization.rhythmWindow,
					});
					rhythmNudge = rhythm.nudgeText;
				}
			}
		} catch (error) {
			deps.logger.warn("turn enrichment context unavailable", { error: errorMessage(error) });
		}
	}

	let activeTasks: string | undefined;
	if (deps.activeTasksHint !== undefined) {
		try {
			activeTasks = await deps.activeTasksHint(request.conversationId);
		} catch (error) {
			deps.logger.debug("active tasks hint unavailable", { error: errorMessage(error) });
		}
	}

	const sections: TurnContextSection[] = [];
	const push = (key: string, text: string | undefined) => {
		if (text !== undefined && text.trim().length > 0) sections.push({ key, text });
	};
	push("clock", clock);
	push("active-tasks", activeTasks);
	push("observation", observation);
	push(TURN_MEMORIES_KEY, recalled);
	push("cross-session", crossSession);
	push("consistency", consistency);
	push("style-avoid", styleAvoid);
	push("rhythm-nudge", rhythmNudge);
	push("stickers", stickerHints);
	push("skills", skillCatalog);
	push("onebot-admin", onebotAdmin);
	push("admin-capabilities", adminCapabilities);
	push("media-generation", mediaGeneration);
	push("media-understanding", mediaUnderstanding);
	push("device-control", deviceControl);
	push("workspace-models", workspaceModels);
	if (socialChat && behavior.includeRuntimeContext) push("live-replies", LIVE_REPLY_GUIDE);
	push("participation", participation);
	push("prompt-hooks", hooks);
	push("cue", cue);
	deps.logger.debug("rendered turn context", {
		durableConversationId: request.conversationId,
		keys: sections.map((entry) => entry.key).join(","),
		renderedChars: sections.reduce((sum, entry) => sum + entry.text.length, 0),
		triggerCount: request.triggers.length,
	});
	return sections;
}

export async function summarizeChatCompaction(
	deps: ContextRuntimeDeps,
	request: ChatCompactionRequest,
): Promise<string | undefined> {
	if (deps.completeText === undefined || deps.renderPrompt === undefined) return undefined;
	const database = deps.database();
	if (database === undefined) return undefined;
	const session = await resolveContextSession(database, request.conversationId);
	if (session === undefined || session.chatKind === "workspace") return undefined;
	if (request.transcript.trim().length === 0) return undefined;
	const system = (await deps.renderPrompt("chat-compaction")).trim();
	if (system.length === 0) return undefined;
	const extra = request.instructions?.trim();
	const previousSummary = request.previousSummary?.trim();
	const prompt = [
		...(previousSummary === undefined || previousSummary.length === 0
			? []
			: [
					"Earlier summary to fold forward (preserve real ongoing topics, facts, and commitments; drop outdated persona claims and brief teasing/banter. Keep explicit ongoing behavioral rules that a user or administrator asked you to follow from now on, such as reply style, brevity, or sticker use: those are standing instructions, not banter):",
					"<previous-summary>",
					previousSummary,
					"</previous-summary>",
					"",
				]),
		"<chat-transcript>",
		request.transcript,
		"</chat-transcript>",
		...(extra === undefined || extra.length === 0 ? [] : ["", "Additional instructions:", extra]),
	].join("\n");
	const summary = await deps.completeText({
		maxTokens: COMPACTION_MAX_TOKENS,
		prompt,
		system,
		...(request.model === undefined ? {} : { model: request.model }),
		...(request.signal === undefined ? {} : { signal: request.signal }),
	});
	const trimmed = summary?.trim();
	if (trimmed === undefined || trimmed.length === 0) {
		throw new Error("Chat compaction returned an empty summary");
	}
	deps.logger.debug("chat compaction summarized", {
		durableConversationId: request.conversationId,
		hadPreviousSummary: previousSummary !== undefined && previousSummary.length > 0,
		reason: request.reason,
		summaryChars: trimmed.length,
		transcriptChars: request.transcript.length,
	});
	return trimmed;
}
