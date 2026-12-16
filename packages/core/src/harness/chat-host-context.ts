import { conversationSummarizer } from "@tanstack/ai-compaction";
import type { AnyTextAdapter, ModelMessage } from "@tanstack/ai";
import type { HarnessPersistence, HarnessSession } from "@tanstack/ai-harness";
import type { MetadataStore } from "@tanstack/ai-persistence";
import type { OutboundEmojiPolicy } from "@tsukaima/contracts";
import {
	PERSONA_SECTION_KEY,
	POLICY_SECTION_KEY,
	SYSTEM_SECTION_KEY,
	TURN_CONTEXT_SECTION_PREFIX,
	TURN_CONTEXT_TAG,
	TURN_MEMORIES_KEY,
	type ContextPromptProvider,
	type TurnContextInput,
	type TurnContextSnapshot,
	type TurnTrigger,
	fallbackBaselineSummary,
	formatCompactionSummary,
	renderTurnContextBlock,
} from "../context.ts";
import type { CoreLogger } from "../logger.ts";
import type { ModelPort } from "../model.ts";
import {
	DEFAULT_CONTEXT_WINDOW,
	MIN_COMPACTION_RESERVE_TOKENS,
	NS_META,
	PINNED_UNICODE_EMOJI_RULE,
	activeModelMessages,
	chatTranscriptFromModelMessages,
	estimateModelMessageTokens,
	estimateTextTokens,
	extractCompactionSummaryFromMessage,
	previousSummaryFromModelMessages,
	type StoredThreadPolicyState,
	type TurnControl,
} from "./chat-host-helpers.ts";
import type {
	CompactConversationResult,
	ConversationContextInspection,
	DurableConversationHostOptions,
	InspectConversationContextOptions,
	SeedConversationBaselineResult,
} from "./chat-host-types.ts";
import type { ChatToolCatalog, ThreadToolAccessState } from "./tool-bridge.ts";

export interface ChatHostContextDeps {
	readonly effectiveModelRefForThread: (
		conversationId: string,
	) => Promise<{ readonly modelId: string; readonly providerId: string }>;
	readonly getDefaultModelRef: () => { readonly modelId: string; readonly providerId: string };
	readonly getModelPort: () => ModelPort | undefined;
	readonly getSession: (conversationId: string) => HarnessSession | undefined;
	readonly hasSession: (conversationId: string) => boolean;
	readonly logger: CoreLogger;
	readonly metadata: MetadataStore;
	readonly openSession: (conversationId: string) => Promise<HarnessSession>;
	readonly options: DurableConversationHostOptions;
	readonly persistence: HarnessPersistence;
	readonly readPolicyState: (conversationId: string) => Promise<StoredThreadPolicyState>;
	readonly readToolAccessState: (
		conversationId: string,
		extraDiscovered?: readonly string[],
	) => Promise<ThreadToolAccessState>;
	readonly resetConversation: (conversationId: string, handoff?: string) => Promise<void>;
	readonly resolveAdapterForThread: (conversationId: string) => Promise<{
		readonly adapter: AnyTextAdapter;
		readonly modelRef: { readonly modelId: string; readonly providerId: string };
	}>;
	readonly safeReadConversationKind: (conversationId: string) => Promise<string | undefined>;
	readonly safeThreadSettings: (
		threadId: string,
	) => Promise<{ readonly instructions?: string } | undefined>;
	readonly toolCatalog: ChatToolCatalog;
}

export class ChatHostContextCoordinator {
	private readonly turnContextSnapshots = new Map<string, TurnContextSnapshot>();
	private readonly deps: ChatHostContextDeps;

	constructor(deps: ChatHostContextDeps) {
		this.deps = deps;
	}

	clearConversation(conversationId: string): void {
		this.turnContextSnapshots.delete(conversationId);
	}

	async buildSystemPrompts(threadId: string, emojiPolicy: OutboundEmojiPolicy): Promise<string[]> {
		const nextSystemPrompts: string[] = [];
		const provider = this.deps.options.contextProvider;
		if (provider !== undefined) {
			const [systemRaw, personaRaw, policyRaw] = await Promise.all([
				provider.renderSystem?.(threadId).catch(() => undefined),
				provider.renderPersona(threadId).catch(() => undefined),
				provider.renderPolicy?.(threadId).catch(() => undefined),
			]);
			if (systemRaw !== undefined && systemRaw.trim().length > 0) {
				nextSystemPrompts.push(`<${SYSTEM_SECTION_KEY}>\n${systemRaw}\n</${SYSTEM_SECTION_KEY}>`);
			}
			if (personaRaw !== undefined && personaRaw.trim().length > 0) {
				nextSystemPrompts.push(
					`<${PERSONA_SECTION_KEY}>\n${personaRaw}\n</${PERSONA_SECTION_KEY}>`,
				);
			}
			if (policyRaw !== undefined && policyRaw.trim().length > 0) {
				nextSystemPrompts.push(`<${POLICY_SECTION_KEY}>\n${policyRaw}\n</${POLICY_SECTION_KEY}>`);
			}
		}
		if (
			emojiPolicy === "forbid" &&
			!nextSystemPrompts.some((p) => p.includes("Never output Unicode emoji characters"))
		) {
			nextSystemPrompts.push(PINNED_UNICODE_EMOJI_RULE);
		}
		const settings = await this.deps.safeThreadSettings(threadId);
		if (settings?.instructions !== undefined && settings.instructions.trim().length > 0) {
			nextSystemPrompts.push(settings.instructions.trim());
		}
		return nextSystemPrompts;
	}

	async injectTurnContextForRun(
		threadId: string,
		operationId: string,
		providerMessages: readonly ModelMessage[],
		turnMeta: TurnControl | undefined,
		nativeEnvelopeIds: readonly string[],
	): Promise<ModelMessage[]> {
		const provider = this.deps.options.contextProvider;
		if (provider?.renderTurnContext === undefined) return [...providerMessages];
		const turnSnapshot = await this.resolveTurnContextSnapshot(
			threadId,
			operationId,
			provider,
			turnMeta?.inputs ?? [],
			turnMeta?.triggers ?? [],
			nativeEnvelopeIds,
		);
		if (turnSnapshot === undefined) return [...providerMessages];
		const block = renderTurnContextBlock(turnSnapshot.sections);
		return block === undefined
			? [...providerMessages]
			: this.injectTurnContextMessage(providerMessages, block);
	}

	async executeCompactionInSession(
		conversationId: string,
		sessionApi: {
			replaceTranscript: (
				messages: Array<ModelMessage>,
				options?: { compaction?: boolean },
			) => Promise<void>;
			transcript: () => Promise<Array<ModelMessage>>;
		},
		instructions?: string,
	): Promise<CompactConversationResult> {
		const messages = await sessionApi.transcript();
		const active = activeModelMessages(messages);
		if (active.length === 0) {
			return { compacted: false, entryId: null, submissionId: null };
		}
		const previousSummary = previousSummaryFromModelMessages(messages);
		const transcript = chatTranscriptFromModelMessages(messages).trim();
		if (transcript.length === 0) {
			return { compacted: false, entryId: null, submissionId: null };
		}

		let summary: string | undefined;
		let summarizeFailed = false;
		const summarize = this.deps.options.contextProvider?.summarizeCompaction;
		if (summarize !== undefined) {
			const modelRef = await this.deps.effectiveModelRefForThread(conversationId);
			try {
				summary = await summarize.call(this.deps.options.contextProvider, {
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
		const isChat =
			this.deps.options.contextProvider?.isChatConversation === undefined
				? false
				: await this.deps.options.contextProvider
						.isChatConversation(conversationId)
						.catch(() => false);
		if (isChat && (summarizeFailed || summary === undefined || summary.trim().length === 0)) {
			// A chat compaction that failed or returned empty must decline cleanly rather than
			// silently overwriting active chat history with a truncated fallback excerpt.
			return { compacted: false, entryId: null, submissionId: null };
		}
		if ((summary === undefined || summary.trim().length === 0) && !isChat) {
			try {
				const resolved = await this.deps.resolveAdapterForThread(conversationId);
				const summarizer = conversationSummarizer({ adapter: resolved.adapter });
				const result = await summarizer(active, {
					...(previousSummary === undefined ? {} : { previousSummary }),
					threadId: conversationId,
				});
				const rawSummary = (typeof result === "string" ? result : result.summary).trim();
				if (rawSummary.length > 0) {
					summary = rawSummary;
				}
			} catch {
				// Fall through to deterministic baseline summary on workspace summarization failure.
			}
		}
		if (!isChat && (summary === undefined || summary.trim().length === 0)) {
			summary = fallbackBaselineSummary(previousSummary, transcript);
		}
		if (summary === undefined || summary.trim().length === 0) {
			return { compacted: false, entryId: null, submissionId: null };
		}

		const summaryMessage: ModelMessage = {
			content: formatCompactionSummary(summary),
			role: "user",
		};
		const policyState = await this.deps.readPolicyState(conversationId);
		const keepTokens = policyState.policy.compaction.keepRecentTokens;
		const kept: ModelMessage[] = [];
		let acc = 0;
		for (let i = active.length - 1; i >= 0; i -= 1) {
			const msg = active[i]!;
			if (extractCompactionSummaryFromMessage(msg) !== undefined) continue;
			const tokens = estimateModelMessageTokens(msg);
			if (acc + tokens > keepTokens && kept.length > 0) break;
			kept.unshift(msg);
			acc += tokens;
		}
		await sessionApi.replaceTranscript([summaryMessage, ...kept], { compaction: true });
		await this.deps.metadata
			.set(NS_META, `baseline:${conversationId}`, summary)
			.catch(() => undefined);
		await this.deps.metadata
			.set(NS_META, `context-stats:${conversationId}`, {
				messageCount: kept.length + 1,
				messagesTokens:
					estimateModelMessageTokens(summaryMessage) +
					kept.reduce((sum, msg) => sum + estimateModelMessageTokens(msg), 0),
				updatedAtMs: Date.now(),
			})
			.catch(() => undefined);
		return {
			compacted: true,
			entryId: `compact:${Date.now()}`,
			submissionId: null,
		};
	}

	async readStoredBaseline(conversationId: string): Promise<string | undefined> {
		const raw = await this.deps.metadata
			.get(NS_META, `baseline:${conversationId}`)
			.catch(() => null);
		if (typeof raw !== "string") return undefined;
		const trimmed = raw.trim();
		return trimmed.length === 0 ? undefined : trimmed;
	}

	async seedBaseline(
		conversationId: string,
		summary: string,
	): Promise<SeedConversationBaselineResult> {
		const trimmed = summary.trim();
		if (trimmed.length === 0) return { method: "none", seeded: false, summaryChars: 0 };
		await this.deps.resetConversation(conversationId, formatCompactionSummary(trimmed));
		return { method: "carry-forward", seeded: true, summaryChars: trimmed.length };
	}

	async seedConversationBaseline(
		targetConversationId: string,
		sourceConversationId: string,
		options: {
			readonly carryForwardPreviousSummary?: boolean;
			readonly instructions?: string;
		} = {},
	): Promise<SeedConversationBaselineResult> {
		const sourceSession = await this.deps.openSession(sourceConversationId).catch(() => undefined);
		if (sourceSession === undefined) return { method: "none", seeded: false, summaryChars: 0 };
		const messages = await sourceSession.transcript().catch(() => []);
		const previousSummary =
			options.carryForwardPreviousSummary === false
				? undefined
				: (previousSummaryFromModelMessages(messages) ??
					(await this.readStoredBaseline(sourceConversationId)));
		const transcript = chatTranscriptFromModelMessages(messages).trim();

		if (transcript.length === 0) {
			if (previousSummary !== undefined && previousSummary.length > 0) {
				await this.deps.resetConversation(
					targetConversationId,
					formatCompactionSummary(previousSummary),
				);
				return {
					method: "carry-forward",
					seeded: true,
					summaryChars: previousSummary.length,
				};
			}
			return { method: "none", seeded: false, summaryChars: 0 };
		}

		const summarize = this.deps.options.contextProvider?.summarizeCompaction;
		if (summarize !== undefined) {
			try {
				const modelRef = await this.deps.effectiveModelRefForThread(sourceConversationId);
				const instructions = options.instructions?.trim();
				const summary = await summarize.call(this.deps.options.contextProvider, {
					conversationId: sourceConversationId,
					...(instructions === undefined || instructions.length === 0 ? {} : { instructions }),
					model: modelRef,
					reason: "manual",
					transcript,
					...(previousSummary === undefined ? {} : { previousSummary }),
				});
				const trimmed = summary?.trim();
				if (trimmed !== undefined && trimmed.length > 0) {
					await this.deps.resetConversation(targetConversationId, formatCompactionSummary(trimmed));
					return { method: "llm", seeded: true, summaryChars: trimmed.length };
				}
			} catch (error) {
				this.deps.logger.warn("Baseline compaction summary failed; falling back to excerpt", {
					error: error instanceof Error ? error.message : String(error),
					sourceConversationId,
					targetConversationId,
				});
			}
		}

		const fallback = fallbackBaselineSummary(previousSummary, transcript);
		if (fallback === undefined || fallback.length === 0) {
			return { method: "none", seeded: false, summaryChars: 0 };
		}
		await this.deps.resetConversation(targetConversationId, formatCompactionSummary(fallback));
		return { method: "fallback", seeded: true, summaryChars: fallback.length };
	}

	async readBaselineSummary(conversationId: string): Promise<string | null> {
		const openSession = this.deps.getSession(conversationId);
		if (openSession !== undefined) {
			const messages = await openSession.transcript().catch(() => [] as ModelMessage[]);
			const fromTranscript = previousSummaryFromModelMessages(messages);
			if (fromTranscript !== undefined) return fromTranscript;
		}
		return (await this.readStoredBaseline(conversationId)) ?? null;
	}

	private async readCachedTranscriptStats(
		conversationId: string,
	): Promise<{ readonly messageCount: number; readonly messagesTokens: number } | undefined> {
		const raw = await this.deps.metadata
			.get(NS_META, `context-stats:${conversationId}`)
			.catch(() => null);
		if (typeof raw !== "object" || raw === null) return undefined;
		const record = raw as { messageCount?: unknown; messagesTokens?: unknown };
		if (
			typeof record.messageCount !== "number" ||
			typeof record.messagesTokens !== "number" ||
			!Number.isFinite(record.messageCount) ||
			!Number.isFinite(record.messagesTokens)
		) {
			return undefined;
		}
		return {
			messageCount: Math.max(0, Math.trunc(record.messageCount)),
			messagesTokens: Math.max(0, Math.trunc(record.messagesTokens)),
		};
	}

	async inspectContext(
		conversationId: string,
		options?: InspectConversationContextOptions,
	): Promise<ConversationContextInspection> {
		const inspected = await this.inspectConversationContext(conversationId, options);
		if (inspected !== undefined) return inspected;
		const modelRef = this.deps.getDefaultModelRef();
		return {
			autocompact: {
				backgroundTokens: 0,
				bufferTokens: 0,
				enabled: false,
				keepRecentTokens: 0,
			},
			baselineSummary: null,
			categories: {
				memoriesTokens: 0,
				messagesTokens: 0,
				otherSystemTokens: 0,
				personaTokens: 0,
				policyTokens: 0,
				toolsTokens: 0,
				turnContextTokens: 0,
			},
			compacted: false,
			contextWindow: DEFAULT_CONTEXT_WINDOW,
			deferredToolsTokens: 0,
			freeSpaceTokens: DEFAULT_CONTEXT_WINDOW,
			measuredUsageTokens: null,
			messageCount: 0,
			model: modelRef,
			sections: [],
			tokenSource: "estimated",
			tools: [],
			usedPercent: 0,
			usedTokens: 0,
		};
	}

	async inspectConversationContext(
		conversationId: string,
		options: InspectConversationContextOptions = {},
	): Promise<ConversationContextInspection | undefined> {
		const exists = await this.deps.metadata.get(NS_META, `exists:${conversationId}`);
		const sessionEntry = await this.deps.persistence.stores.sessions
			?.get({ threadId: conversationId })
			.catch(() => undefined);
		if (exists !== true && sessionEntry === undefined && !this.deps.hasSession(conversationId)) {
			return undefined;
		}

		const session =
			options.refresh === true
				? await this.deps.openSession(conversationId)
				: this.deps.getSession(conversationId);
		const [messages, policyState, access, settings, kind] = await Promise.all([
			session === undefined
				? Promise.resolve<ModelMessage[] | undefined>(undefined)
				: session.transcript().catch(() => [] as ModelMessage[]),
			this.deps.readPolicyState(conversationId),
			this.deps.readToolAccessState(conversationId),
			this.deps.safeThreadSettings(conversationId),
			this.deps.safeReadConversationKind(conversationId),
		]);
		const modelRef = await this.deps.effectiveModelRefForThread(conversationId);
		const resolvedPiModel = this.deps
			.getModelPort()
			?.models.getModel(modelRef.providerId, modelRef.modelId);
		const contextWindow = resolvedPiModel?.contextWindow ?? DEFAULT_CONTEXT_WINDOW;

		const comp = policyState.policy.compaction;
		const reserveTokens =
			comp.triggerTokens > 0 && contextWindow > 0
				? Math.max(MIN_COMPACTION_RESERVE_TOKENS, contextWindow - comp.triggerTokens)
				: comp.reserveTokens;
		const bufferTokens = comp.enabled
			? Math.min(reserveTokens, contextWindow > 0 ? contextWindow : reserveTokens)
			: 0;

		const { deferred, offered } = this.deps.toolCatalog.inspectForThread(
			access,
			options.omittedTools,
			kind === "workspace" ? "workspace" : "chat",
		);
		const toolsTokens = offered.length === 0 ? 0 : estimateTextTokens(JSON.stringify(offered));
		const deferredToolsTokens =
			deferred.length === 0 ? 0 : estimateTextTokens(JSON.stringify(deferred));
		const toolItems = [
			...offered.map((item) => ({
				deferred: false,
				description: item.description,
				name: item.name,
				tokens: estimateTextTokens(JSON.stringify(item)),
			})),
			...deferred.map((item) => ({
				deferred: true,
				description: item.description,
				name: item.name,
				tokens: estimateTextTokens(JSON.stringify(item)),
			})),
		];

		const sectionItems: { key: string; text: string; tokens: number }[] = [];
		let personaTokens = 0;
		let policyTokens = 0;
		let memoriesTokens = 0;
		let turnContextTokens = 0;
		let otherSystemTokens = 0;

		const provider = this.deps.options.contextProvider;
		if (provider !== undefined) {
			const [systemRaw, personaRaw, policyRaw, turnRaw] = await Promise.all([
				provider.renderSystem?.(conversationId).catch(() => undefined),
				provider.renderPersona(conversationId).catch(() => undefined),
				provider.renderPolicy?.(conversationId).catch(() => undefined),
				this.turnContextSnapshots.get(conversationId) !== undefined
					? Promise.resolve(this.turnContextSnapshots.get(conversationId)?.sections)
					: provider
							.renderTurnContext?.({
								conversationId,
								inputs: [],
								nowMs: Date.now(),
								triggers: [],
							})
							.catch(() => undefined),
			]);
			const addSection = (key: string, value: string | undefined) => {
				if (value === undefined || value.trim().length === 0) return;
				const text = `<${key}>\n${value}\n</${key}>`;
				const tokens = estimateTextTokens(text);
				if (tokens <= 0) return;
				sectionItems.push({ key, text, tokens });
				if (key === PERSONA_SECTION_KEY) personaTokens += tokens;
				else if (key === POLICY_SECTION_KEY) policyTokens += tokens;
				else otherSystemTokens += tokens;
			};
			addSection(SYSTEM_SECTION_KEY, systemRaw);
			addSection(PERSONA_SECTION_KEY, personaRaw);
			addSection(POLICY_SECTION_KEY, policyRaw);
			if (turnRaw !== undefined && turnRaw.length > 0) {
				turnContextTokens += estimateTextTokens(`<${TURN_CONTEXT_TAG}>\n</${TURN_CONTEXT_TAG}>`);
				for (const entry of turnRaw) {
					const block = renderTurnContextBlock([entry]);
					if (block === undefined) continue;
					const tokens = estimateTextTokens(block);
					const key = `${TURN_CONTEXT_SECTION_PREFIX}${entry.key}`;
					sectionItems.push({ key, text: block, tokens });
					if (entry.key === TURN_MEMORIES_KEY) memoriesTokens += tokens;
					else turnContextTokens += tokens;
				}
			}
		}

		if (settings?.instructions !== undefined && settings.instructions.trim().length > 0) {
			const text = `<instructions>\n${settings.instructions}\n</instructions>`;
			const tokens = estimateTextTokens(text);
			sectionItems.push({ key: "instructions", text, tokens });
			otherSystemTokens += tokens;
		}

		let messageCount = 0;
		let messagesTokens = 0;
		let baselineSummary: string | null = null;
		if (messages !== undefined) {
			const active = activeModelMessages(messages);
			const messageBaseline = previousSummaryFromModelMessages(messages);
			const storedBaseline =
				messageBaseline === undefined ? await this.readStoredBaseline(conversationId) : undefined;
			baselineSummary = messageBaseline ?? storedBaseline ?? null;
			const hasStoredBaselineOnly =
				active.length === 0 && messageBaseline === undefined && storedBaseline !== undefined;
			messageCount = active.length + (hasStoredBaselineOnly ? 1 : 0);
			messagesTokens =
				active.reduce((sum, msg) => sum + estimateModelMessageTokens(msg), 0) +
				(hasStoredBaselineOnly ? estimateTextTokens(formatCompactionSummary(storedBaseline)) : 0);
			await this.deps.metadata
				.set(NS_META, `context-stats:${conversationId}`, {
					messageCount,
					messagesTokens,
					updatedAtMs: Date.now(),
				})
				.catch(() => undefined);
		} else {
			const [storedBaseline, cachedStats] = await Promise.all([
				this.readStoredBaseline(conversationId),
				this.readCachedTranscriptStats(conversationId),
			]);
			baselineSummary = storedBaseline ?? null;
			const estimated = cachedStats ?? options.fallbackTranscriptStats;
			const baselineTokens =
				storedBaseline === undefined
					? 0
					: estimateTextTokens(formatCompactionSummary(storedBaseline));
			if (estimated !== undefined && (estimated.messageCount > 0 || estimated.messagesTokens > 0)) {
				messageCount = estimated.messageCount;
				messagesTokens =
					cachedStats !== undefined
						? estimated.messagesTokens
						: estimated.messagesTokens + baselineTokens;
			} else if (storedBaseline !== undefined) {
				messageCount = 1;
				messagesTokens = baselineTokens;
			}
		}
		const usedTokens =
			toolsTokens +
			personaTokens +
			policyTokens +
			memoriesTokens +
			turnContextTokens +
			otherSystemTokens +
			messagesTokens;
		const freeSpaceTokens =
			contextWindow > 0 ? Math.max(0, contextWindow - usedTokens - bufferTokens) : 0;
		const usedPercent = contextWindow > 0 ? Math.min(100, (usedTokens / contextWindow) * 100) : 0;

		return {
			autocompact: {
				backgroundTokens: comp.backgroundTokens,
				bufferTokens,
				enabled: comp.enabled,
				keepRecentTokens: comp.keepRecentTokens,
			},
			baselineSummary,
			categories: {
				memoriesTokens,
				messagesTokens,
				otherSystemTokens,
				personaTokens,
				policyTokens,
				toolsTokens,
				turnContextTokens,
			},
			compacted: baselineSummary !== null,
			contextWindow,
			deferredToolsTokens,
			freeSpaceTokens,
			measuredUsageTokens: null,
			messageCount,
			model: modelRef,
			sections: sectionItems,
			tokenSource: "estimated",
			tools: toolItems,
			usedPercent,
			usedTokens,
		};
	}

	async resolveTurnContextSnapshot(
		threadId: string,
		operationId: string,
		provider: ContextPromptProvider,
		inputs: readonly TurnContextInput[],
		triggers: readonly TurnTrigger[],
		nativeEnvelopeIds: readonly string[] = [],
	): Promise<TurnContextSnapshot | undefined> {
		if (provider.renderTurnContext === undefined) return undefined;
		const cacheKey = `${threadId}:${operationId}`;
		if (provider.refreshTurnContext !== true) {
			const cached = this.turnContextSnapshots.get(cacheKey);
			if (cached !== undefined) return cached;
		}
		try {
			const nowMs = Date.now();
			const sections = await provider.renderTurnContext({
				conversationId: threadId,
				inputs,
				nativeEnvelopeIds,
				nowMs,
				triggers,
			});
			const snapshot: TurnContextSnapshot = {
				renderedAtMs: nowMs,
				sections: sections.map((entry) => ({ key: entry.key, text: entry.text })),
			};
			this.turnContextSnapshots.set(threadId, snapshot);
			this.turnContextSnapshots.set(cacheKey, snapshot);
			return snapshot;
		} catch {
			return undefined;
		}
	}

	injectTurnContextMessage(messages: readonly ModelMessage[], block: string): ModelMessage[] {
		let index = messages.length;
		while (index > 0) {
			const previous = messages[index - 1];
			if (previous === undefined) break;
			if (previous.role === "assistant" && (previous.toolCalls?.length ?? 0) === 0) break;
			index -= 1;
		}
		while (index < messages.length && messages[index]?.role !== "user") index += 1;
		if (index >= messages.length) index = messages.length;
		const ephemeralMsg: ModelMessage = { content: block, role: "user" };
		return [...messages.slice(0, index), ephemeralMsg, ...messages.slice(index)];
	}
}
