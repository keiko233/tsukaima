import {
	type AnyTextAdapter,
	type ChatMiddleware,
	type ContentPart,
	EventType,
	type ModelMessage,
	type StreamChunk,
} from "@tanstack/ai";
import { type FinishContext, type TurnAdditions, definePlugin } from "@tanstack/ai-harness";
import type { MetadataStore } from "@tanstack/ai-persistence";
import type { ConversationPolicy, OutboundEmojiPolicy } from "@tsukaima/contracts";
import { LENGTH_CONTINUATION_PROMPT } from "../context.ts";
import { resolveOutboundEmojiPolicy, sanitizeOutboundEmojiText } from "../emoji-guard.ts";
import {
	REPETITION_REWRITE_PROMPT,
	RHYTHM_REWRITE_PROMPT,
	sanitizeOutboundMetaLeaks,
} from "../humanize.ts";
import {
	type ChatRunKind,
	isSilentBackgroundTool,
	isSubstantiveNarration,
	samplingOverrides,
} from "../run-hooks.ts";
import { flushStreamLines } from "../stream-lines.ts";
import { extractLurkMarker } from "../trigger.ts";
import {
	COMPACT_COMMAND_NAME,
	NS_SUBMISSION,
	injectEphemeralToolImagesFromMap,
	mergeNativeModelContext,
	modelMessageText,
	stashEphemeralToolImagesInMap,
	type StoredSubmissionState,
	type StoredThreadPolicyState,
	type TurnControl,
} from "./chat-host-helpers.ts";
import {
	CHAT_STEP_WRAP_UP_PROMPT,
	buildStepGuardFallbackText,
	evaluateChatStepGuard,
	recordRunToolGuardStep,
	shouldWrapUpChatRun,
} from "./chat-host-step-guard.ts";
import type { ChatHostContextCoordinator } from "./chat-host-context.ts";
import type { ChatHostTurnDispatcher } from "./chat-host-turn-dispatch.ts";
import {
	activityIdFromSubmissionRequestId,
	type ConversationAnswer,
	type DurableConversationHostOptions,
} from "./chat-host-types.ts";
import type { createRunProgressObserver } from "./run-progress.ts";
import {
	applyRunChunk,
	createRunTrackState,
	emptyLiveRunSnapshot,
	executeRunTool,
	liveRunSnapshot,
	type RunTrackState,
} from "./run-track-state.ts";
import type { ChatToolCatalog, ThreadToolAccessState } from "./tool-bridge.ts";

interface RecoveredTurn {
	readonly activityId: string;
	readonly kind: ChatRunKind;
	readonly requestId: string;
	readonly threadId: string;
}

export interface ChatHostSessionPluginDeps
	extends
		Pick<
			ChatHostContextCoordinator,
			"buildSystemPrompts" | "executeCompactionInSession" | "injectTurnContextForRun"
		>,
		Pick<
			ChatHostTurnDispatcher,
			| "activeRunSince"
			| "deleteOperationThread"
			| "getOperationThread"
			| "hasSubmissionWaiter"
			| "setOperationThread"
			| "settleAdmittedSubmission"
			| "turnControlsForOperation"
		> {
	readonly effectiveEmojiPolicy: (
		conversationId: string,
		policy?: ConversationPolicy,
	) => Promise<OutboundEmojiPolicy>;
	readonly getBaseAdapter: () => AnyTextAdapter;
	readonly getResolvedAdapterForThread: (threadId: string) => AnyTextAdapter | undefined;
	readonly isClosed: () => boolean;
	readonly metadata: MetadataStore;
	readonly nativeEnvelopeIds: (threadId: string) => Promise<readonly string[]>;
	readonly options: DurableConversationHostOptions;
	readonly readPolicyState: (conversationId: string) => Promise<StoredThreadPolicyState>;
	readonly readToolAccessState: (
		conversationId: string,
		extraDiscovered?: readonly string[],
	) => Promise<ThreadToolAccessState>;
	readonly recordDiscoveredTools: (
		conversationId: string,
		names: readonly string[],
	) => Promise<void>;
	readonly resolveAdapterForThread: (conversationId: string) => Promise<{
		readonly adapter: AnyTextAdapter;
		readonly modelRef: { readonly modelId: string; readonly providerId: string };
	}>;
	readonly runProgress: ReturnType<typeof createRunProgressObserver>;
	readonly safeReadConversationKind: (conversationId: string) => Promise<string | undefined>;
	readonly scanDiscoveredToolsFromMessages: (
		conversationId: string,
		messages: readonly ModelMessage[],
	) => string[];
	readonly toolCatalog: ChatToolCatalog;
}

export class ChatHostSessionPlugin {
	private readonly activeRuns = new Map<string, RunTrackState>();
	private readonly runsByOperation = new Map<string, RunTrackState>();
	private readonly runTurnMetadata = new Map<string, TurnControl>();
	private readonly recoveredTurns = new Map<string, RecoveredTurn>();
	private readonly nativeJoinContexts = new Set<string>();
	private readonly ephemeralToolImages = new Map<string, Map<string, readonly ContentPart[]>>();
	private readonly deps: ChatHostSessionPluginDeps;

	constructor(deps: ChatHostSessionPluginDeps) {
		this.deps = deps;
	}

	getActiveRun(conversationId: string): RunTrackState | undefined {
		return this.activeRuns.get(conversationId);
	}

	hasActiveRun(conversationId: string): boolean {
		return this.activeRuns.has(conversationId);
	}

	listActiveRuns(): readonly [string, RunTrackState][] {
		return [...this.activeRuns.entries()];
	}

	getRunByOperation(operationId: string): RunTrackState | undefined {
		return this.runsByOperation.get(operationId);
	}

	setRunTurnMetadata(requestId: string, control: TurnControl): void {
		this.runTurnMetadata.set(requestId, control);
	}

	deleteRunTurnMetadata(requestId: string): void {
		this.runTurnMetadata.delete(requestId);
	}

	markNativeJoinContext(operationId: string): void {
		this.nativeJoinContexts.add(operationId);
	}

	createChatSessionPlugin() {
		return definePlugin({
			lifetime: "session",
			name: "tsukaima:chat-orchestration",
			setup: async (ctx) => {
				const threadId = ctx.session.threadId;
				await this.deps.resolveAdapterForThread(threadId).catch(() => undefined);

				const middleware: ChatMiddleware = {
					name: "tsukaima:chat-middleware",
					onConfig: async (mwCtx, config) => {
						if (mwCtx.phase !== "beforeModel") return undefined;
						const [policyState, kind] = await Promise.all([
							this.deps.readPolicyState(threadId),
							this.deps.safeReadConversationKind(threadId),
						]);
						const emojiPolicy = await this.deps.effectiveEmojiPolicy(threadId, policyState.policy);

						// Discover any tools already returned by tool_search in earlier transcript messages
						const discovered = this.deps.scanDiscoveredToolsFromMessages(threadId, config.messages);
						const access = await this.deps.readToolAccessState(threadId, discovered);
						const surface = kind === "workspace" ? "workspace" : kind === "goal" ? "goal" : "chat";
						const tools = this.deps.toolCatalog.buildChatToolsForThread({
							access,
							onDiscovered: async (names) => {
								await this.deps.recordDiscoveredTools(threadId, names);
							},
							onEphemeralToolImages: (callId, parts) => {
								stashEphemeralToolImagesInMap(this.ephemeralToolImages, threadId, callId, parts);
							},
							surface,
							threadId,
						});

						const nextSystemPrompts = await this.deps.buildSystemPrompts(threadId, emojiPolicy);

						// Render ephemeral <turn-context> into providerMessages only before actual model calls
						let providerMessages = config.providerMessages ?? config.messages;
						if (providerMessages !== config.messages) {
							providerMessages = mergeNativeModelContext(providerMessages, config.messages);
						}
						if (
							this.deps.options.contextProvider?.renderTurnContext !== undefined &&
							!this.nativeJoinContexts.has(mwCtx.runId)
						) {
							const turnMeta = await this.deps.turnControlsForOperation(
								threadId,
								mwCtx.runId,
								[],
								config.messages,
							);
							providerMessages = await this.deps.injectTurnContextForRun(
								threadId,
								mwCtx.runId,
								providerMessages,
								turnMeta,
								await this.deps.nativeEnvelopeIds(threadId),
							);
						}

						providerMessages = injectEphemeralToolImagesFromMap(
							this.ephemeralToolImages,
							threadId,
							providerMessages,
						);
						const guarded = evaluateChatStepGuard({
							consumeGoalNudge: this.deps.options.consumeGoalNudge,
							conversationId: threadId,
							maxChatToolSteps: this.deps.options.maxChatToolSteps,
							providerMessages,
							run: this.runsByOperation.get(mwCtx.runId) ?? this.activeRuns.get(threadId),
							surface,
							tools,
						});

						const sampling = samplingOverrides(policyState.policy.generation);
						const mergedModelOptions =
							sampling === undefined
								? config.modelOptions
								: { ...config.modelOptions, ...sampling };

						return {
							...(mergedModelOptions === undefined ? {} : { modelOptions: mergedModelOptions }),
							providerMessages: guarded.providerMessages,
							systemPrompts: nextSystemPrompts,
							tools: guarded.tools,
						};
					},
					onStart: (mwCtx) => {
						this.ensureActiveRun(threadId, mwCtx.runId, mwCtx.provider, mwCtx.model);
					},
					onChunk: (mwCtx, chunk) => {
						this.handleStreamChunk(threadId, mwCtx.runId, chunk);
					},
					onBeforeToolCall: (mwCtx, hookCtx) => {
						this.handleToolExecuting(threadId, mwCtx.runId, hookCtx.toolCallId, hookCtx.toolName);
					},
					onAfterToolCall: async (mwCtx, hookCtx) => {
						if (!hookCtx.ok) return;
						const run = this.runsByOperation.get(mwCtx.runId);
						if (run === undefined) return;
						await this.deps.runProgress.result(threadId, run, hookCtx.toolName, hookCtx.result);
					},
					onError: (mwCtx, info) => {
						this.finishActiveRun(
							threadId,
							info.error instanceof Error ? info.error.message : String(info.error),
							mwCtx.runId,
						);
						this.recoveredTurns.delete(mwCtx.runId);
						this.deps.deleteOperationThread(mwCtx.runId);
					},
					onAbort: (mwCtx) => {
						this.finishActiveRun(threadId, undefined, mwCtx.runId);
						this.recoveredTurns.delete(mwCtx.runId);
						this.deps.deleteOperationThread(mwCtx.runId);
					},
				};

				return {
					adapter: (turn) => {
						if (turn.overrides?.adapter !== undefined) return turn.overrides.adapter;
						return this.deps.getResolvedAdapterForThread(threadId) ?? this.deps.getBaseAdapter();
					},
					commands: {
						[COMPACT_COMMAND_NAME]: {
							description: "Compact conversation transcript",
							run: async (cmdInput: unknown) => {
								const instructions =
									typeof cmdInput === "object" &&
									cmdInput !== null &&
									"instructions" in cmdInput &&
									typeof (cmdInput as { instructions?: unknown }).instructions === "string"
										? (cmdInput as { instructions: string }).instructions
										: undefined;
								return this.deps.executeCompactionInSession(threadId, ctx.session, instructions);
							},
						},
					},
					middleware: [middleware],
					onTurnStart: (turn) => {
						this.deps.setOperationThread(turn.operationId, threadId);
						if (turn.inputId !== undefined) {
							const turnContext = turn.context as
								| { readonly activityId?: string; readonly kind?: ChatRunKind }
								| undefined;
							const kind = turnContext?.kind ?? "chat";
							this.ensureActiveRun(threadId, turn.operationId, undefined, undefined, {
								kind,
								submissionRequestId: turn.inputId,
							});
							this.deps.runProgress.start(threadId, turn.inputId, true);
							if (!this.deps.hasSubmissionWaiter(`${threadId}\0${turn.inputId}`)) {
								this.recoveredTurns.set(turn.operationId, {
									activityId:
										turnContext?.activityId ?? activityIdFromSubmissionRequestId(turn.inputId),
									kind,
									requestId: turn.inputId,
									threadId,
								});
								this.deps.options.onSubmissionResumed?.({
									conversationId: threadId,
									placed: true,
									requestId: turn.inputId,
								});
							}
						}
					},
				};
			},
		});
	}

	async handleBeforeFinish(ctx: FinishContext): Promise<TurnAdditions | undefined> {
		const threadId = ctx.session.threadId;
		const run = this.activeRuns.get(threadId);
		if (run === undefined) return undefined;

		const policyState = await this.deps.readPolicyState(threadId);
		const policy = policyState.policy;

		if (run.kind === "chat" && run.lastFinishReason === "length") {
			if (policy.generation.lengthTruncation !== "continue") return undefined;
			if (run.lengthContinuations >= policy.generation.maxLengthContinuations) return undefined;
			run.lengthContinuations += 1;
			const prefixText = sanitizeOutboundMetaLeaks(run.currentCallText).text;
			const lurk = extractLurkMarker(prefixText);
			if (
				!lurk.lurk &&
				lurk.text.length > 0 &&
				isSubstantiveNarration(lurk.text) &&
				this.deps.options.onNarration !== undefined &&
				this.deps.options.hasDirectSend?.(threadId) !== true
			) {
				const emojiPolicy = await this.deps.effectiveEmojiPolicy(threadId, policy);
				const sanitized = sanitizeOutboundEmojiText(lurk.text, { policy: emojiPolicy });
				if (!sanitized.becameEmpty) {
					void Promise.resolve(
						this.deps.options.onNarration({
							conversationId: threadId,
							kind: "length-prefix",
							narrationId: `length:${ctx.operationId}:${run.lengthContinuations}`,
							text: sanitized.text,
							toolNames: [],
						}),
					).catch(() => undefined);
				}
			}
			return { messages: [{ content: LENGTH_CONTINUATION_PROMPT, role: "user" }] };
		}

		if (
			run.kind === "chat" &&
			this.deps.options.checkRepetitionRewrite !== undefined &&
			(policy.humanization.repetitionRewriteEnabled || policy.humanization.rhythmVarietyEnabled) &&
			run.rewriteContinuations < 1
		) {
			const cleanText = extractLurkMarker(sanitizeOutboundMetaLeaks(run.currentCallText).text).text;
			if (cleanText.length > 0) {
				try {
					const check = await this.deps.options.checkRepetitionRewrite(threadId, cleanText);
					const allowedByPolicy =
						check?.reason === "rhythm"
							? policy.humanization.rhythmVarietyEnabled
							: policy.humanization.repetitionRewriteEnabled;
					if (check?.rewrite === true && allowedByPolicy) {
						run.rewriteContinuations += 1;
						const prompt =
							check.reason === "rhythm" ? RHYTHM_REWRITE_PROMPT : REPETITION_REWRITE_PROMPT;
						return { messages: [{ content: prompt, role: "user" }] };
					}
				} catch {
					// Fail open on rewrite check errors
				}
			}
		}

		if (
			shouldWrapUpChatRun(run, this.deps.options.maxChatToolSteps) &&
			run.wrapUpContinuations < 1 &&
			run.currentCallText.trim().length === 0
		) {
			run.wrapUpContinuations += 1;
			run.forceWrapUp = true;
			return { messages: [{ content: CHAT_STEP_WRAP_UP_PROMPT, role: "user" }] };
		}

		const recovered = this.recoveredTurns.get(ctx.operationId);
		if (recovered !== undefined) {
			this.recoveredTurns.delete(ctx.operationId);
			await this.finalizeRecoveredTurn(recovered, run, ctx.messages);
		}

		return undefined;
	}

	private async finalizeRecoveredTurn(
		recovered: RecoveredTurn,
		run: RunTrackState,
		messages: readonly ModelMessage[],
	): Promise<void> {
		const { activityId, kind, requestId, threadId } = recovered;
		await run.streamFlushQueue.catch(() => undefined);

		const lastAssistant = messages.toReversed().find((message) => message.role === "assistant");
		const fallbackText = lastAssistant === undefined ? "" : modelMessageText(lastAssistant).trim();
		const rawText = (run.currentCallText.trim() || fallbackText).trim();
		if (rawText.length > 0) this.deps.runProgress.visible(threadId);

		const policyState = await this.deps.readPolicyState(threadId);
		const emojiPolicy = await this.deps.effectiveEmojiPolicy(threadId, policyState.policy);
		const sanitized =
			rawText.length === 0
				? undefined
				: sanitizeOutboundEmojiText(rawText, { policy: emojiPolicy });
		const truncated = run.lastFinishReason === "length";
		const entryId = run.operationId;

		this.finishActiveRun(threadId);

		try {
			let answerText = sanitized?.text;
			let answerTruncated = truncated;
			if (rawText.length === 0 || sanitized === undefined || sanitized.becameEmpty) {
				const delegated = await this.deps.runProgress.delegated(threadId, kind, run);
				if (
					!delegated &&
					kind === "chat" &&
					shouldWrapUpChatRun(run, this.deps.options.maxChatToolSteps)
				) {
					answerText = buildStepGuardFallbackText(run);
					answerTruncated = true;
				} else {
					await this.deps.metadata.set(NS_SUBMISSION, `${threadId}\0${requestId}`, {
						activityId,
						entryId,
						kind,
						reason: "answer_has_no_text",
						status: "unanswered",
					} satisfies StoredSubmissionState);
					if (!delegated && kind === "chat") {
						await this.deps.runProgress.unanswered({
							conversationId: threadId,
							kind,
							reason: "answer_has_no_text",
							submissionRequestId: requestId,
						});
					}
					this.deps.settleAdmittedSubmission(threadId, requestId);
					return;
				}
			}

			await this.deps.metadata.set(NS_SUBMISSION, `${threadId}\0${requestId}`, {
				activityId,
				entryId,
				kind,
				status: "answered",
				text: answerText!,
				...(answerTruncated ? { truncated: true } : {}),
			} satisfies StoredSubmissionState);

			const answer: ConversationAnswer = {
				activityId,
				conversationId: threadId,
				entryId,
				submissionRequestId: requestId,
				text: answerText!,
				...(answerTruncated ? { truncated: true } : {}),
			};
			if (kind === "chat" && this.deps.options.onAnswer !== undefined) {
				this.deps.settleAdmittedSubmission(threadId, requestId, true);
				await Promise.resolve(this.deps.options.onAnswer(answer)).catch(() => undefined);
			} else {
				this.deps.settleAdmittedSubmission(threadId, requestId);
			}
		} finally {
			this.deps.runProgress.stop(threadId);
		}
	}

	private ensureActiveRun(
		threadId: string,
		operationId: string,
		provider?: string,
		model?: string,
		extra?: { readonly kind?: ChatRunKind; readonly submissionRequestId?: string },
	): RunTrackState {
		const existing = this.runsByOperation.get(operationId);
		if (existing !== undefined && existing.operationId === operationId) {
			if (extra?.submissionRequestId !== undefined && existing.submissionRequestId === undefined) {
				existing.submissionRequestId = extra.submissionRequestId;
			}
			const currentMeta = this.runTurnMetadata.get(existing.submissionRequestId ?? "");
			if (currentMeta !== undefined) existing.runningRequest = currentMeta.runningRequest;
			if (provider !== undefined && model !== undefined) {
				existing.model = { modelId: model, providerId: provider };
			}
			return existing;
		}
		const meta =
			extra?.submissionRequestId === undefined
				? undefined
				: this.runTurnMetadata.get(extra.submissionRequestId);
		const created = createRunTrackState({
			kind: extra?.kind ?? meta?.kind ?? "chat",
			model:
				provider !== undefined && model !== undefined
					? { modelId: model, providerId: provider }
					: undefined,
			operationId,
			runningRequest: meta?.runningRequest ?? "",
			startedAtMs: this.deps.activeRunSince(threadId) ?? Date.now(),
			submissionRequestId: extra?.submissionRequestId,
		});
		this.runsByOperation.set(operationId, created);
		this.activeRuns.set(threadId, created);
		return created;
	}

	private handleStreamChunk(threadId: string, operationId: string, chunk: StreamChunk): void {
		const run = this.ensureActiveRun(threadId, operationId);
		applyRunChunk(run, chunk);
		switch (chunk.type) {
			case EventType.RUN_STARTED:
			case EventType.REASONING_MESSAGE_CONTENT:
			case EventType.TOOL_CALL_START:
			case EventType.TOOL_CALL_ARGS:
			case EventType.TOOL_CALL_END:
			case EventType.RUN_ERROR:
				this.emitLiveRunSnapshot(threadId, run);
				break;
			case EventType.TEXT_MESSAGE_CONTENT:
				if (sanitizeOutboundMetaLeaks(run.currentCallText).text.trim().length > 0) {
					this.deps.runProgress.visible(threadId);
				}
				if (this.deps.options.onNarration !== undefined) {
					const partialSnapshot = run.partialText;
					const genIndex = run.generationIndex;
					run.streamFlushQueue = run.streamFlushQueue
						.then(() => this.flushStreamLinesForRun(threadId, run, partialSnapshot, genIndex))
						.catch(() => undefined);
				}
				this.emitLiveRunSnapshot(threadId, run);
				break;
			case EventType.TOOL_CALL_RESULT:
				this.deps.runProgress.tools(threadId, run);
				this.emitLiveRunSnapshot(threadId, run);
				break;
			case EventType.RUN_FINISHED:
				if (run.lastFinishReason === "tool_calls" && this.deps.options.onNarration !== undefined) {
					const callText = run.currentCallText;
					const toolNames = [...run.currentCallToolNames];
					run.streamFlushQueue = run.streamFlushQueue
						.then(() => this.emitToolPreambleNarration(threadId, run, callText, toolNames))
						.catch(() => undefined);
				}
				break;
		}
	}

	private handleToolExecuting(
		threadId: string,
		operationId: string,
		toolCallId: string,
		toolName: string,
	): void {
		const run = this.ensureActiveRun(threadId, operationId);
		executeRunTool(run, toolCallId, toolName);
		recordRunToolGuardStep(run, toolName);
		this.deps.runProgress.tools(threadId, run);
		this.emitLiveRunSnapshot(threadId, run);
	}

	finishActiveRun(threadId: string, failure?: string, operationId?: string): void {
		const run = this.runsByOperation.get(operationId ?? "") ?? this.activeRuns.get(threadId);
		if (run === undefined) return;
		this.runsByOperation.delete(run.operationId);
		this.nativeJoinContexts.delete(run.operationId);
		if (this.activeRuns.get(threadId) === run) {
			const replacement = [...this.runsByOperation.values()]
				.filter((candidate) => this.deps.getOperationThread(candidate.operationId) === threadId)
				.at(-1);
			if (replacement === undefined) {
				this.activeRuns.delete(threadId);
				this.ephemeralToolImages.delete(threadId);
			} else {
				this.activeRuns.set(threadId, replacement);
			}
		}
		if (this.deps.options.onLiveRun !== undefined) {
			this.deps.options.onLiveRun({
				...emptyLiveRunSnapshot(threadId, run.startedAtMs),
				...(failure === undefined ? {} : { failure }),
			});
		}
	}

	private emitLiveRunSnapshot(threadId: string, run: RunTrackState): void {
		this.deps.options.onLiveRun?.(liveRunSnapshot(threadId, run));
	}

	private async flushStreamLinesForRun(
		threadId: string,
		run: RunTrackState,
		partialText: string,
		generationIndex: number,
	): Promise<void> {
		const onNarration = this.deps.options.onNarration;
		if (onNarration === undefined || this.deps.isClosed()) return;
		const policyState = await this.deps.readPolicyState(threadId);
		if (!policyState.policy.pacing.streamingLineFlushEnabled) return;
		const kind = await this.deps.safeReadConversationKind(threadId);
		if (kind === "workspace" || kind === "task" || kind === "plugin") return;
		const emojiPolicy = resolveOutboundEmojiPolicy(
			kind ?? "",
			policyState.policy.pacing.emojiPolicy,
		);
		const flushed = flushStreamLines({
			afterLine: run.streamFlushAfterLineByGen.get(generationIndex) ?? 0,
			enabled: true,
			emojiPolicy,
			partialText,
			repetitionRewriteEnabled:
				policyState.policy.humanization.repetitionRewriteEnabled ||
				policyState.policy.humanization.rhythmVarietyEnabled,
		});
		run.streamFlushAfterLineByGen.set(generationIndex, flushed.afterLine);
		for (const line of flushed.lines) {
			if (this.deps.isClosed()) return;
			await onNarration({
				conversationId: threadId,
				kind: "stream-line",
				narrationId: `stream:${run.operationId}:g${generationIndex}:${line.index}`,
				text: line.text,
				toolNames: [],
			});
		}
	}

	private async emitToolPreambleNarration(
		threadId: string,
		run: RunTrackState,
		callText: string,
		toolNames: readonly string[],
	): Promise<void> {
		const onNarration = this.deps.options.onNarration;
		if (onNarration === undefined || this.deps.isClosed()) return;
		const policyState = await this.deps.readPolicyState(threadId);
		const policy = policyState.policy;
		if (!policy.pacing.narrationEnabled || run.kind !== "chat") return;
		if (
			toolNames.length > 0 &&
			toolNames.every((name) =>
				isSilentBackgroundTool(name, this.deps.options.isSilentBackgroundTool),
			)
		) {
			return;
		}
		if (toolNames.some((name) => this.deps.options.isDirectSendTool?.(name) === true)) return;
		if (this.deps.options.hasDirectSend?.(threadId) === true) return;

		const raw = sanitizeOutboundMetaLeaks(callText).text.trim();
		const lurk = extractLurkMarker(raw);
		if (lurk.lurk || lurk.text.length === 0 || !isSubstantiveNarration(lurk.text)) return;

		const emojiPolicy = await this.deps.effectiveEmojiPolicy(threadId, policy);
		const sanitized = sanitizeOutboundEmojiText(lurk.text, { policy: emojiPolicy });
		if (sanitized.becameEmpty || !isSubstantiveNarration(sanitized.text)) return;

		run.narrationRound += 1;
		await Promise.resolve(
			onNarration({
				conversationId: threadId,
				kind: "tool-preamble",
				narrationId: `narration:${run.operationId}:${run.narrationRound}`,
				text: sanitized.text,
				toolNames: [...toolNames],
			}),
		).catch(() => undefined);
	}
}
