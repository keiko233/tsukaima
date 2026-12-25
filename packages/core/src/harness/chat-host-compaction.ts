import { conversationSummarizer } from "@tanstack/ai-compaction";
import type { AnyTextAdapter, ModelMessage } from "@tanstack/ai";
import type { MetadataStore } from "@tanstack/ai-persistence";
import {
	type ContextPromptProvider,
	fallbackBaselineSummary,
	formatCompactionSummary,
} from "../context.ts";
import type { CoreLogger } from "../logger.ts";
import {
	NS_META,
	activeModelMessages,
	chatTranscriptFromModelMessages,
	estimateModelMessageTokens,
	extractCompactionSummaryFromMessage,
	previousSummaryFromModelMessages,
	type StoredThreadPolicyState,
} from "./chat-host-helpers.ts";
import type { CompactConversationResult } from "./chat-host-types.ts";
import {
	CompactionCircuitBreaker,
	archiveMessagesToEpisodes,
	microcompactToolPayloads,
	type EpisodeStorePort,
} from "./microcompact.ts";
import {
	runParallelBlockCompaction,
	type CompactableMessage,
	type CompactionBlockSummary,
} from "./parallel-block-compaction.ts";
import { stripPersonaContractAnchor } from "./persona-anchor.ts";

export interface ThreeTierCompactionSessionApi {
	replaceTranscript: (
		messages: Array<ModelMessage>,
		options?: { compaction?: boolean },
	) => Promise<void>;
	transcript: () => Promise<Array<ModelMessage>>;
}

export interface ThreeTierCompactionDeps {
	readonly breaker: CompactionCircuitBreaker;
	readonly contextProvider?: ContextPromptProvider | undefined;
	readonly effectiveModelRefForThread: (
		conversationId: string,
	) => Promise<{ readonly modelId: string; readonly providerId: string }>;
	readonly episodeStore?: EpisodeStorePort | undefined;
	readonly logger: CoreLogger;
	readonly metadata: MetadataStore;
	readonly parallelBlockCache?: Map<string, CompactionBlockSummary> | undefined;
	readonly parallelBlockSizeMessages?: number | undefined;
	readonly useParallelBlockCompaction?: boolean | undefined;
	readonly readPolicyState: (conversationId: string) => Promise<StoredThreadPolicyState>;
	readonly resolveAdapterForThread: (conversationId: string) => Promise<{
		readonly adapter: AnyTextAdapter;
		readonly modelRef: { readonly modelId: string; readonly providerId: string };
	}>;
	readonly resolvePersonaAnchor?:
		| ((conversationId: string) => Promise<string | undefined> | string | undefined)
		| undefined;
	readonly safeReadConversationKind: (conversationId: string) => Promise<string | undefined>;
}

const MIN_PARALLEL_COMPACTION_MESSAGES = 12;

function toCompactableMessages(
	conversationId: string,
	messages: readonly ModelMessage[],
): CompactableMessage[] {
	return messages.map((message, index) => {
		const rawContent =
			typeof message.content === "string"
				? message.content
				: Array.isArray(message.content)
					? message.content
							.map((part) => (part.type === "text" ? part.content : `[${part.type}]`))
							.join("\n")
					: "";
		const role: CompactableMessage["role"] =
			message.role === "assistant" || message.role === "user" || message.role === "tool"
				? message.role
				: "system";
		return {
			content: rawContent,
			id: `${conversationId}:m${index}:${rawContent.length}`,
			role,
			tokenEstimate: estimateModelMessageTokens(message),
		};
	});
}

async function resolveSafePersonaAnchorText(
	deps: ThreeTierCompactionDeps,
	conversationId: string,
): Promise<string | undefined> {
	if (deps.resolvePersonaAnchor === undefined) return undefined;
	try {
		const raw = await deps.resolvePersonaAnchor(conversationId);
		const trimmed = raw?.trim() ?? "";
		return trimmed.length > 0 ? trimmed : undefined;
	} catch (error) {
		deps.logger.warn("Post-compaction persona anchor resolution failed", {
			conversationId,
			error: error instanceof Error ? error.message : String(error),
		});
		return undefined;
	}
}

function stripPriorAnchorsFromMessages(messages: readonly ModelMessage[]): ModelMessage[] {
	const cleaned: ModelMessage[] = [];
	for (const msg of messages) {
		if (msg.role !== "user" || typeof msg.content !== "string") {
			cleaned.push(msg);
			continue;
		}
		if (extractCompactionSummaryFromMessage(msg) !== undefined) {
			const summary = extractCompactionSummaryFromMessage(msg);
			if (summary !== undefined) {
				cleaned.push({
					...msg,
					content: formatCompactionSummary(stripPersonaContractAnchor(summary)),
				});
			}
			continue;
		}
		const stripped = stripPersonaContractAnchor(msg.content);
		if (stripped.length === 0) continue;
		cleaned.push(stripped === msg.content ? msg : { ...msg, content: stripped });
	}
	return cleaned;
}

function formatSummaryMessageWithAnchor(
	summary: string,
	anchorText: string | undefined,
): ModelMessage {
	const formattedSummary = formatCompactionSummary(stripPersonaContractAnchor(summary));
	return {
		content: anchorText === undefined ? formattedSummary : `${formattedSummary}\n\n${anchorText}`,
		role: "user",
	};
}

function attachAnchorWithoutConsecutiveUserTurn(
	messages: readonly ModelMessage[],
	anchorText: string | undefined,
): ModelMessage[] {
	if (anchorText === undefined) return [...messages];
	if (messages.length === 0) return [{ content: anchorText, role: "user" }];
	const first = messages[0]!;
	if (first.role === "user" && typeof first.content === "string") {
		const base = stripPersonaContractAnchor(first.content);
		const mergedContent = base.length > 0 ? `${anchorText}\n\n${base}` : anchorText;
		return [{ ...first, content: mergedContent }, ...messages.slice(1)];
	}
	return [{ content: anchorText, role: "user" }, ...messages];
}

function selectKeptTailMessages(
	messages: readonly ModelMessage[],
	keepTokens: number,
): ModelMessage[] {
	const kept: ModelMessage[] = [];
	let acc = 0;
	for (let i = messages.length - 1; i >= 0; i -= 1) {
		const msg = messages[i]!;
		if (extractCompactionSummaryFromMessage(msg) !== undefined) continue;
		const tokens = estimateModelMessageTokens(msg);
		if (acc + tokens > keepTokens && kept.length > 0) break;
		kept.unshift(msg);
		acc += tokens;
	}
	// Never orphan a leading `role: "tool"` message without its preceding `assistant` toolCall!
	while (kept.length > 0 && kept[0]?.role === "tool") {
		const firstIdx = messages.indexOf(kept[0]);
		if (firstIdx > 0 && messages[firstIdx - 1]?.role === "assistant") {
			kept.unshift(messages[firstIdx - 1]!);
			break;
		}
		kept.shift();
	}
	return kept;
}

async function persistCompactionStats(
	metadata: MetadataStore,
	conversationId: string,
	messages: readonly ModelMessage[],
	summary?: string,
): Promise<void> {
	if (summary !== undefined) {
		await metadata.set(NS_META, `baseline:${conversationId}`, summary).catch(() => undefined);
	}
	const messagesTokens = messages.reduce((sum, msg) => sum + estimateModelMessageTokens(msg), 0);
	await metadata
		.set(NS_META, `context-stats:${conversationId}`, {
			messageCount: messages.length,
			messagesTokens,
			updatedAtMs: Date.now(),
		})
		.catch(() => undefined);
}

/**
 * Execute 3-tier lossless session compaction:
 * - Stage A: Archive raw active messages to L2 `memory_episodes` (aborting compaction if archival throws).
 * - Stage B: Collapse stale bulky tool outputs (`> 1,200` chars) into episode pointers; skip Stage C
 *   when estimated tokens drop below `triggerTokens` and no manual instructions were supplied.
 * - Stage C: Run LLM summarization guarded by a 3-strike `CompactionCircuitBreaker`.
 */
export async function executeThreeTierCompaction(
	deps: ThreeTierCompactionDeps,
	conversationId: string,
	sessionApi: ThreeTierCompactionSessionApi,
	instructions?: string,
): Promise<CompactConversationResult> {
	const messages = await sessionApi.transcript();
	const active = stripPriorAnchorsFromMessages(activeModelMessages(messages));
	if (active.length === 0) {
		return { compacted: false, entryId: null, submissionId: null };
	}

	const kind = await deps.safeReadConversationKind(conversationId);
	const surface: "chat" | "goal" | undefined =
		kind === "workspace" || kind === "coding" ? undefined : kind === "goal" ? "goal" : "chat";

	// Stage A: Lossless L2 episode archival (fail-safe: abort compaction if archival throws).
	let episodePointers = new Map<number, { readonly episodeId: string; readonly seq: number }>();
	if (deps.episodeStore !== undefined && surface !== undefined) {
		try {
			episodePointers = await archiveMessagesToEpisodes({
				conversationId,
				episodeStore: deps.episodeStore,
				harnessLogId: `compaction:${conversationId}`,
				messages: active,
				surface,
			});
		} catch (error) {
			deps.logger.warn(
				"Stage A L2 episode archival failed; aborting compaction to preserve history",
				{
					conversationId,
					error: error instanceof Error ? error.message : String(error),
				},
			);
			return { compacted: false, entryId: null, submissionId: null };
		}
	}

	const policyState = await deps.readPolicyState(conversationId);
	const compPolicy = policyState.policy.compaction;
	const rawPriorSummary = previousSummaryFromModelMessages(messages);
	const priorSummary =
		rawPriorSummary === undefined ? undefined : stripPersonaContractAnchor(rawPriorSummary);

	// Stage B: Zero-LLM deterministic microcompaction of stale bulky tool results.
	const micro = microcompactToolPayloads(active, {
		episodePointersByIndex: episodePointers,
	});
	const manualForceSummary = instructions !== undefined && instructions.trim().length > 0;
	if (
		micro.changed &&
		!manualForceSummary &&
		compPolicy.triggerTokens > 0 &&
		micro.estimatedTokensAfter < compPolicy.triggerTokens
	) {
		const anchorText = await resolveSafePersonaAnchorText(deps, conversationId);
		const bodyWithoutHeadSummary = micro.messages.filter(
			(msg, idx) => !(idx === 0 && extractCompactionSummaryFromMessage(msg) !== undefined),
		);
		const nextTranscript: ModelMessage[] =
			priorSummary !== undefined
				? [formatSummaryMessageWithAnchor(priorSummary, anchorText), ...bodyWithoutHeadSummary]
				: attachAnchorWithoutConsecutiveUserTurn(bodyWithoutHeadSummary, anchorText);
		await sessionApi.replaceTranscript(nextTranscript, { compaction: true });
		await persistCompactionStats(deps.metadata, conversationId, nextTranscript);
		return {
			compacted: true,
			entryId: `microcompact:${Date.now()}`,
			submissionId: null,
		};
	}

	const workingActive = micro.changed ? micro.messages : active;
	const previousSummary = priorSummary;
	const transcript = chatTranscriptFromModelMessages(workingActive).trim();
	if (transcript.length === 0 && previousSummary === undefined) {
		return { compacted: false, entryId: null, submissionId: null };
	}

	const isChat =
		deps.contextProvider?.isChatConversation === undefined
			? false
			: await deps.contextProvider.isChatConversation(conversationId).catch(() => false);

	// Stage C: Circuit-broken structured LLM summary.
	if (deps.breaker.isOpen(conversationId)) {
		const kept = selectKeptTailMessages(workingActive, compPolicy.keepRecentTokens);
		const pointerHeader =
			episodePointers.size > 0
				? `[Compaction circuit breaker active; earlier turns preserved in L2 episodes (${episodePointers.size} archived entries). Use episode_search / episode_read to inspect.]`
				: (previousSummary ?? fallbackBaselineSummary(previousSummary, transcript));
		if (pointerHeader === undefined || pointerHeader.trim().length === 0) {
			return { compacted: false, entryId: null, submissionId: null };
		}
		const anchorText = await resolveSafePersonaAnchorText(deps, conversationId);
		const breakerMsg = formatSummaryMessageWithAnchor(pointerHeader, anchorText);
		const nextTranscript = [breakerMsg, ...kept];
		await sessionApi.replaceTranscript(nextTranscript, { compaction: true });
		await persistCompactionStats(deps.metadata, conversationId, nextTranscript, pointerHeader);
		return {
			compacted: true,
			entryId: `compact-breaker:${Date.now()}`,
			submissionId: null,
		};
	}

	let summary: string | undefined;
	let summarizeFailed = false;
	const summarize = deps.contextProvider?.summarizeCompaction;
	if (summarize !== undefined) {
		const modelRef = await deps.effectiveModelRefForThread(conversationId);
		if (
			deps.useParallelBlockCompaction === true &&
			workingActive.length >= MIN_PARALLEL_COMPACTION_MESSAGES
		) {
			try {
				const compactable = toCompactableMessages(conversationId, workingActive);
				const parallel = await runParallelBlockCompaction(compactable, {
					blockSizeMessages: deps.parallelBlockSizeMessages ?? 6,
					cache: deps.parallelBlockCache,
					preserveRecentMessages: 4,
					summarizeBlock: async (block) => {
						const blockTranscript = block
							.map((item) => `${item.role === "assistant" ? "Assistant" : "User"}: ${item.content}`)
							.join("\n");
						return (
							(await summarize.call(deps.contextProvider, {
								conversationId,
								...(instructions === undefined ? {} : { instructions }),
								model: modelRef,
								reason: "manual",
								transcript: blockTranscript,
							})) ?? ""
						);
					},
				});
				const parts = parallel.blockSummaries
					.map((b) => b.summary.trim())
					.filter((text) => text.length > 0);
				if (parts.length > 0) {
					summary =
						previousSummary !== undefined && previousSummary.trim().length > 0
							? `${previousSummary.trim()}\n\n${parts.join("\n\n")}`
							: parts.join("\n\n");
				}
			} catch {
				// Fall through to sequential single-shot summarization below.
			}
		}
		if (summary === undefined || summary.trim().length === 0) {
			try {
				summary = await summarize.call(deps.contextProvider, {
					conversationId,
					...(instructions === undefined ? {} : { instructions }),
					model: modelRef,
					reason: "manual",
					transcript,
					...(previousSummary === undefined ? {} : { previousSummary }),
				});
			} catch {
				summarizeFailed = true;
			}
		}
	}

	if (isChat && (summarizeFailed || summary === undefined || summary.trim().length === 0)) {
		deps.breaker.recordFailure(conversationId);
		return { compacted: false, entryId: null, submissionId: null };
	}

	if ((summary === undefined || summary.trim().length === 0) && !isChat) {
		try {
			const resolved = await deps.resolveAdapterForThread(conversationId);
			const summarizer = conversationSummarizer({ adapter: resolved.adapter });
			const result = await summarizer(workingActive, {
				...(previousSummary === undefined ? {} : { previousSummary }),
				threadId: conversationId,
			});
			const rawSummary = (typeof result === "string" ? result : result.summary).trim();
			if (rawSummary.length > 0) {
				summary = rawSummary;
			}
		} catch {
			summarizeFailed = true;
		}
	}

	if (summarizeFailed && (summary === undefined || summary.trim().length === 0)) {
		deps.breaker.recordFailure(conversationId);
	} else if (summary !== undefined && summary.trim().length > 0) {
		deps.breaker.recordSuccess(conversationId);
	}

	if (!isChat && (summary === undefined || summary.trim().length === 0)) {
		summary = fallbackBaselineSummary(previousSummary, transcript);
	}
	if (summary === undefined || summary.trim().length === 0) {
		return { compacted: false, entryId: null, submissionId: null };
	}

	const cleanSummary = stripPersonaContractAnchor(summary);
	const anchorText = await resolveSafePersonaAnchorText(deps, conversationId);
	const summaryMessage = formatSummaryMessageWithAnchor(cleanSummary, anchorText);
	const kept = selectKeptTailMessages(workingActive, compPolicy.keepRecentTokens);
	const finalTranscript = [summaryMessage, ...kept];
	await sessionApi.replaceTranscript(finalTranscript, { compaction: true });
	await persistCompactionStats(deps.metadata, conversationId, finalTranscript, cleanSummary);
	return {
		compacted: true,
		entryId: `compact:${Date.now()}`,
		submissionId: null,
	};
}
