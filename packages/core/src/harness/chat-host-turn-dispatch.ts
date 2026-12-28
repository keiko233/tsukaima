import { randomUUID } from "node:crypto";
import type { AnyTextAdapter, ModelMessage } from "@tanstack/ai";
import type { HarnessSession, UserInput } from "@tanstack/ai-harness";
import type { MetadataStore } from "@tanstack/ai-persistence";
import type { ConversationPolicy, OutboundEmojiPolicy } from "@tsukaima/contracts";
import type { TurnContextInput, TurnTrigger } from "../context.ts";
import { sanitizeOutboundEmojiText } from "../emoji-guard.ts";
import { type ConversationExecutionLock, withConversationLock } from "../execution-lock.ts";
import type { CoreLogger } from "../logger.ts";
import type { ChatRunKind } from "../run-hooks.ts";
import {
	NS_META,
	NS_SUBMISSION,
	buildBackgroundUserInput,
	envelopeTrigger as extractEnvelopeTrigger,
	envelopeTurnInput as extractEnvelopeTurnInput,
	toReasoningRequest,
	triggerSenderExternalId,
	type StoredEnvelope,
	type StoredSubmissionState,
	type StoredThreadPolicyState,
	type TurnControl,
} from "./chat-host-helpers.ts";
import {
	activityIdFromSubmissionRequestId,
	type AdmittedTurn,
	type BackgroundTurnImage,
	type BackgroundTurnInput,
	type BackgroundTurnOrigin,
	type BackgroundTurnResult,
	type ConversationAnswer,
	type DurableConversationHostOptions,
	type SubmissionAnswerResolution,
} from "./chat-host-types.ts";
import { imTurnRecord, type ImLogState } from "./im-records.ts";
import type { createRunProgressObserver } from "./run-progress.ts";
import {
	cancelSessionWaitingInput,
	listSessionWaitingInputs,
	promoteSessionWaitingInput,
} from "./chat-host-queue.ts";
import { reconcileConversationRuntimeEpoch } from "./chat-host-runtime-epoch.ts";
import { buildStepGuardFallbackText, shouldWrapUpChatRun } from "./chat-host-step-guard.ts";
import { freezeBeforeSteer, type RunTrackState } from "./run-track-state.ts";

export interface DispatchTurnSubmissionInput {
	readonly activityId: string;
	readonly backgroundImages?: readonly BackgroundTurnImage[] | undefined;
	readonly backgroundPrompt?: string | undefined;
	readonly conversationId: string;
	readonly envelopes: readonly StoredEnvelope[];
	readonly kind: ChatRunKind;
	readonly midRun: boolean;
	readonly origin?: BackgroundTurnOrigin | undefined;
	readonly requestId: string;
	readonly whenBusy: "follow-up" | "steer";
	readonly working: boolean;
}

export interface ChatHostTurnDispatchDeps {
	readonly deleteRunTurnMetadata: (requestId: string) => void;
	readonly effectiveEmojiPolicy: (
		conversationId: string,
		policy?: ConversationPolicy,
	) => Promise<OutboundEmojiPolicy>;
	readonly envelopesToText: (envelopes: readonly StoredEnvelope[]) => string;
	readonly envelopesToUserInput: (
		envelopes: readonly StoredEnvelope[],
		adapter: AnyTextAdapter,
	) => Promise<UserInput>;
	readonly executionLock: ConversationExecutionLock;
	readonly finishActiveRun: (threadId: string, failure?: string, operationId?: string) => void;
	readonly hasSession?: (conversationId: string) => boolean;
	readonly getActiveRun: (conversationId: string) => RunTrackState | undefined;
	readonly getRunByOperation: (operationId: string) => RunTrackState | undefined;
	readonly invalidateDiscoveredTools: (
		conversationId: string,
		names: readonly string[],
	) => Promise<void>;
	readonly isClosed: () => boolean;
	readonly isConversationWorking: (conversationId: string) => Promise<boolean>;
	readonly logger: CoreLogger;
	readonly metadata: MetadataStore;
	readonly openSession: (conversationId: string) => Promise<HarnessSession>;
	readonly options: DurableConversationHostOptions;
	readonly readPolicyState: (conversationId: string) => Promise<StoredThreadPolicyState>;
	readonly resolveAdapterForThread: (conversationId: string) => Promise<{
		readonly adapter: AnyTextAdapter;
		readonly modelRef: { readonly modelId: string; readonly providerId: string };
	}>;
	readonly resolveSubmissionAnswer: (
		conversationId: string,
		submissionRequestId: string,
	) => Promise<SubmissionAnswerResolution>;
	readonly runProgress: ReturnType<typeof createRunProgressObserver>;
	readonly setRunTurnMetadata: (requestId: string, control: TurnControl) => void;
}

export class ChatHostTurnDispatcher {
	private readonly activeSubmissions = new Map<string, Map<string, { startedAtMs: number }>>();
	private readonly answerWaiters = new Map<
		string,
		{
			readonly promise: Promise<ConversationAnswer | undefined>;
			resolve: (answer: ConversationAnswer | undefined) => void;
		}
	>();
	private readonly operationToThread = new Map<string, string>();
	private readonly primaryRequestByOperation = new Map<string, string>();
	private readonly latestRequestByOperation = new Map<string, string>();
	private readonly submissionWaiters = new Map<string, Promise<void>>();
	private readonly deps: ChatHostTurnDispatchDeps;

	constructor(deps: ChatHostTurnDispatchDeps) {
		this.deps = deps;
	}

	hasActiveSubmissions(conversationId: string): boolean {
		return this.activeSubmissions.has(conversationId);
	}

	setOperationThread(operationId: string, threadId: string): void {
		this.operationToThread.set(operationId, threadId);
	}

	deleteOperationThread(operationId: string): void {
		this.operationToThread.delete(operationId);
	}

	getOperationThread(operationId: string): string | undefined {
		return this.operationToThread.get(operationId);
	}

	hasSubmissionWaiter(key: string): boolean {
		return this.submissionWaiters.has(key);
	}

	#exists = async (id: string): Promise<boolean> =>
		this.deps.hasSession?.(id) === true ||
		(await this.deps.metadata.get(NS_META, `exists:${id}`)) !== null;
	listWaitingInputs(id: string) {
		return listSessionWaitingInputs(this.deps.openSession, this.#exists, id);
	}
	cancelWaitingInput(id: string, inputId: string) {
		return cancelSessionWaitingInput(
			this.deps.openSession,
			this.#exists,
			id,
			inputId,
			this.deps.options.onQueueChanged,
		);
	}
	promoteWaitingInput(id: string, inputId: string) {
		return promoteSessionWaitingInput(
			this.deps.openSession,
			this.#exists,
			id,
			inputId,
			this.deps.options.onQueueChanged,
		);
	}

	disposeConversation(conversationId: string): void {
		this.activeSubmissions.delete(conversationId);
	}

	async waitForPendingSubmissions(): Promise<void> {
		await Promise.allSettled(Array.from(this.submissionWaiters.values()));
	}

	async waitForAnswer(
		conversationId: string,
		submissionId: string,
	): Promise<ConversationAnswer | undefined> {
		const key = `${conversationId}\0${submissionId}`;
		const waiter = this.answerWaiters.get(key);
		if (waiter !== undefined) return waiter.promise;
		const resolved = await this.deps.resolveSubmissionAnswer(conversationId, submissionId);
		if (resolved.status === "answered") {
			return {
				activityId: activityIdFromSubmissionRequestId(submissionId),
				conversationId,
				entryId: resolved.entryId,
				submissionRequestId: submissionId,
				text: resolved.text,
				...(resolved.truncated === true ? { truncated: true } : {}),
			};
		}
		return undefined;
	}

	async turnControlsForOperation(
		threadId: string,
		operationId: string,
		joinedInputIds: readonly string[] = [],
		messages: readonly ModelMessage[] = [],
	): Promise<TurnControl | undefined> {
		const session = await this.deps.openSession(threadId);
		const state = (await session.logState()) as ImLogState | undefined;
		if (state === undefined) return undefined;
		const run = this.deps.getActiveRun(threadId);
		const primaryInputId =
			this.primaryRequestByOperation.get(operationId) ??
			(run?.operationId === operationId ? run.submissionRequestId : undefined) ??
			this.latestRequestByOperation.get(operationId);
		const primaryIndex = state.turns.findIndex((turn) => turn.inputId === primaryInputId);
		if (primaryIndex < 0) return undefined;
		const primary = state.turns[primaryIndex];
		if (primary === undefined) return undefined;
		const latestInputId = this.latestRequestByOperation.get(operationId);
		const latestIndex = state.turns.findIndex((turn) => turn.inputId === latestInputId);
		const joined = new Set(joinedInputIds);
		const controls = state.turns
			.slice(primaryIndex, latestIndex < 0 ? undefined : latestIndex + 1)
			.filter((turn) => {
				if (turn.inputId === primary.inputId) return true;
				return (
					joined.has(turn.inputId) ||
					messages.some((message) => message.id === `user-${turn.inputId}`)
				);
			});
		return {
			...primary,
			inputs: controls.flatMap((turn) => turn.inputs),
			triggers: controls.flatMap((turn) => turn.triggers),
		};
	}

	async dispatchTurnSubmission(input: DispatchTurnSubmissionInput): Promise<string> {
		const { conversationId, requestId } = input;
		const triggerSenderId =
			input.kind === "chat" ? triggerSenderExternalId(input.envelopes) : undefined;
		const session = await this.deps.openSession(conversationId);
		const resolvedAdapter = await this.deps.resolveAdapterForThread(conversationId);
		const policyState = await this.deps.readPolicyState(conversationId);
		const reasoning = toReasoningRequest(policyState.thinkingLevel);
		const triggers = input.envelopes
			.map((env) => extractEnvelopeTrigger(env))
			.filter((trigger): trigger is TurnTrigger => trigger !== undefined);
		const inputs = input.envelopes
			.map((env) => extractEnvelopeTurnInput(env))
			.filter((item): item is TurnContextInput => item !== undefined);

		const control: TurnControl = {
			activityId: input.activityId,
			conversationId,
			inputs,
			kind: input.kind,
			runningRequest: input.backgroundPrompt ?? this.deps.envelopesToText(input.envelopes),
			triggers,
		};
		this.deps.setRunTurnMetadata(requestId, control);

		const waiter = this.createAnswerWaiter(conversationId, requestId);
		this.deps.runProgress.start(conversationId, requestId, input.midRun === true);

		let admitted = false;
		try {
			const turn: AdmittedTurn = {
				activityId: input.activityId,
				conversationId,
				...(input.midRun ? { midRun: true } : {}),
				...(input.origin === undefined ? {} : { origin: input.origin }),
				...(triggerSenderId === undefined ? {} : { senderExternalId: triggerSenderId }),
				submissionRequestId: requestId,
				whenBusy: input.whenBusy,
			};
			admitted = true;
			if (input.kind === "background") {
				await this.deps.options.onBackgroundTurnAdmitted?.(turn);
			} else {
				await this.deps.options.onTurnAdmitted?.(turn);
			}

			await this.deps.metadata.set(NS_SUBMISSION, `${conversationId}\0${requestId}`, {
				activityId: input.activityId,
				kind: input.kind,
				status: "queued",
			} satisfies StoredSubmissionState);
			await session.appendRecords({
				inputId: `turn:${requestId}`,
				records: [imTurnRecord({ ...control, inputId: requestId })],
			});
			if (input.kind === "chat" && this.deps.options.getRuntimeCapabilitySnapshot !== undefined) {
				try {
					const snapshot = await this.deps.options.getRuntimeCapabilitySnapshot();
					if (snapshot !== undefined) {
						await reconcileConversationRuntimeEpoch({
							conversationId,
							current: snapshot,
							invalidateDiscoveredTools: this.deps.invalidateDiscoveredTools,
							metadata: this.deps.metadata,
							session,
						});
					}
				} catch (error) {
					this.deps.logger.warn("Runtime epoch reconciliation failed; continuing turn", {
						conversationId,
						error: error instanceof Error ? error.message : String(error),
					});
				}
			}

			const sendMode = input.working
				? input.whenBusy === "steer"
					? "steer"
					: "followUp"
				: "prompt";
			if (sendMode === "steer") {
				const activeRun = this.deps.getActiveRun(conversationId);
				if (activeRun !== undefined) freezeBeforeSteer(activeRun);
			}
			const turnOptions = {
				context: {
					activityId: input.activityId,
					inputs,
					kind: input.kind,
					requestId,
					runningRequest: control.runningRequest,
					triggers,
				},
				inputId: requestId,
				overrides: {
					adapter: resolvedAdapter.adapter,
					...(reasoning === undefined ? {} : { reasoning }),
				},
			};
			const message =
				input.backgroundPrompt !== undefined
					? buildBackgroundUserInput(
							input.backgroundPrompt,
							input.backgroundImages,
							resolvedAdapter.adapter,
						)
					: await this.deps.envelopesToUserInput(input.envelopes, resolvedAdapter.adapter);
			const op = session.send(message, { ...turnOptions, mode: sendMode });

			const receipt = await op.receipt;
			if (receipt.status === "rejected") {
				this.settleAdmittedSubmission(conversationId, requestId);
				waiter.resolve(undefined);
				throw new Error(`Submission rejected: ${receipt.reason}`);
			}

			await this.deps.metadata.set(NS_SUBMISSION, `${conversationId}\0${requestId}`, {
				activityId: input.activityId,
				kind: input.kind,
				status: "placed",
			} satisfies StoredSubmissionState);

			if (input.working) {
				this.deps.options.onQueueChanged?.(conversationId);
			}

			let joinedExisting = false;
			if (receipt.operationId !== undefined) {
				this.operationToThread.set(receipt.operationId, conversationId);
				this.latestRequestByOperation.set(receipt.operationId, requestId);
				if (this.primaryRequestByOperation.has(receipt.operationId)) {
					joinedExisting = true;
				} else {
					this.primaryRequestByOperation.set(receipt.operationId, requestId);
				}
			}

			this.trackSubmission(conversationId, requestId);
			const observation = this.observeTurnOperation({
				activityId: input.activityId,
				conversationId,
				joinedExisting,
				kind: input.kind,
				operation: op,
				...(receipt.operationId === undefined ? {} : { operationId: receipt.operationId }),
				requestId,
				waiterResolve: waiter.resolve,
			});
			this.submissionWaiters.set(`${conversationId}\0${requestId}`, observation);
			void observation.finally(() => {
				this.submissionWaiters.delete(`${conversationId}\0${requestId}`);
			});
			return receipt.status;
		} catch (error) {
			if ((this.activeSubmissions.get(conversationId)?.size ?? 0) === 0) {
				this.deps.runProgress.stop(conversationId);
			}
			if (admitted) this.settleAdmittedSubmission(conversationId, requestId);
			waiter.resolve(undefined);
			throw error;
		}
	}

	private createAnswerWaiter(conversationId: string, submissionId: string) {
		const key = `${conversationId}\0${submissionId}`;
		let resolveFn!: (answer: ConversationAnswer | undefined) => void;
		const promise = new Promise<ConversationAnswer | undefined>((resolve) => {
			resolveFn = resolve;
		});
		this.answerWaiters.set(key, { promise, resolve: resolveFn });
		return {
			promise,
			resolve: (answer: ConversationAnswer | undefined) => {
				this.answerWaiters.delete(key);
				resolveFn(answer);
			},
		};
	}

	private observeTurnOperation(input: {
		readonly activityId: string;
		readonly conversationId: string;
		readonly joinedExisting?: boolean;
		readonly kind: ChatRunKind;
		readonly operation: PromiseLike<{ readonly text: string }>;
		readonly operationId?: string;
		readonly requestId: string;
		readonly waiterResolve: (answer: ConversationAnswer | undefined) => void;
	}): Promise<void> {
		const {
			activityId,
			conversationId,
			joinedExisting = false,
			kind,
			operation,
			operationId,
			requestId,
			waiterResolve,
		} = input;
		return (async () => {
			let settledNotified = false;
			const notifySettled = (preserveReplyState?: boolean) => {
				if (settledNotified) return;
				settledNotified = true;
				this.settleAdmittedSubmission(
					conversationId,
					requestId,
					preserveReplyState,
					joinedExisting,
				);
			};

			try {
				const result = await Promise.resolve(operation);
				const run =
					operationId === undefined ? undefined : this.deps.getRunByOperation(operationId);
				if (run !== undefined) {
					await run.streamFlushQueue.catch(() => undefined);
				}

				const policyState = await this.deps.readPolicyState(conversationId);
				const emojiPolicy = await this.deps.effectiveEmojiPolicy(
					conversationId,
					policyState.policy,
				);
				const rawText = (run?.currentCallText.trim() || result.text.trim()).trim();
				if (run !== undefined && rawText.length > 0) this.deps.runProgress.visible(conversationId);
				const sanitized =
					rawText.length === 0
						? undefined
						: sanitizeOutboundEmojiText(rawText, { policy: emojiPolicy });
				const truncated = run?.lastFinishReason === "length";
				const entryId = joinedExisting ? requestId : (run?.operationId ?? operationId ?? requestId);

				if (!joinedExisting) {
					this.deps.finishActiveRun(conversationId, undefined, operationId);
				}

				let answerText = sanitized?.text;
				let answerTruncated = truncated;
				if (rawText.length === 0 || sanitized === undefined || sanitized.becameEmpty) {
					const delegated = await this.deps.runProgress.delegated(conversationId, kind, run);
					if (
						!delegated &&
						kind === "chat" &&
						run !== undefined &&
						shouldWrapUpChatRun(run, this.deps.options.maxChatToolSteps)
					) {
						answerText = buildStepGuardFallbackText(run);
						answerTruncated = true;
					} else {
						await this.deps.metadata.set(NS_SUBMISSION, `${conversationId}\0${requestId}`, {
							activityId,
							entryId,
							kind,
							reason: "answer_has_no_text",
							status: "unanswered",
						} satisfies StoredSubmissionState);
						if (!delegated && kind === "chat") {
							await this.deps.runProgress.unanswered({
								conversationId,
								kind,
								reason: "answer_has_no_text",
								submissionRequestId: requestId,
							});
						}
						notifySettled();
						waiterResolve(undefined);
						return;
					}
				}

				await this.deps.metadata.set(NS_SUBMISSION, `${conversationId}\0${requestId}`, {
					activityId,
					entryId,
					kind,
					status: "answered",
					text: answerText!,
					...(answerTruncated ? { truncated: true } : {}),
				} satisfies StoredSubmissionState);

				const answer: ConversationAnswer = {
					activityId,
					conversationId,
					entryId,
					submissionRequestId: requestId,
					text: answerText!,
					...(answerTruncated ? { truncated: true } : {}),
				};
				waiterResolve(answer);

				if (!joinedExisting && kind === "chat" && this.deps.options.onAnswer !== undefined) {
					notifySettled(true);
					await this.deps.options.onAnswer(answer);
				} else {
					notifySettled(joinedExisting);
				}
			} catch (error) {
				const run =
					operationId === undefined ? undefined : this.deps.getRunByOperation(operationId);
				const delegated = await this.deps.runProgress.failure(conversationId, kind, run);
				this.deps.finishActiveRun(
					conversationId,
					error instanceof Error ? error.message : String(error),
					operationId,
				);
				if (!this.deps.isClosed()) {
					const reason = error instanceof Error ? error.message : String(error);
					await this.deps.metadata.set(NS_SUBMISSION, `${conversationId}\0${requestId}`, {
						activityId,
						kind,
						reason: delegated ? `delegated:${reason}` : reason,
						status: "unanswered",
					} satisfies StoredSubmissionState);
					const aborted =
						error instanceof Error &&
						(error.name === "AbortError" ||
							error.message === "Cancelled." ||
							error.message === "Cancelled before it started.");
					if (aborted) {
						this.deps.logger.debug("Conversation turn aborted before completion", {
							conversationId,
							requestId,
						});
					} else {
						this.deps.logger.error("Failed to observe conversation answer", {
							conversationId,
							error,
							requestId,
						});
					}
					await this.deps.runProgress.unanswered({
						conversationId,
						kind,
						reason,
						submissionRequestId: requestId,
					});
				}
				notifySettled();
				waiterResolve(undefined);
			} finally {
				if (joinedExisting || (this.activeSubmissions.get(conversationId)?.size ?? 0) <= 1) {
					this.deps.runProgress.stop(conversationId);
				}
				if (!joinedExisting && operationId !== undefined) {
					this.primaryRequestByOperation.delete(operationId);
					this.latestRequestByOperation.delete(operationId);
				}
				notifySettled();
				this.untrackSubmission(conversationId, requestId);
				this.deps.deleteRunTurnMetadata(requestId);
			}
		})();
	}

	async submitBackgroundTurn(input: BackgroundTurnInput): Promise<BackgroundTurnResult> {
		return withConversationLock(
			input.conversationId,
			() => this.submitBackgroundTurnLocked(input),
			this.deps.executionLock,
		);
	}

	private async submitBackgroundTurnLocked(
		input: BackgroundTurnInput,
	): Promise<BackgroundTurnResult> {
		const conversationId = input.conversationId;
		await this.deps.metadata.set(NS_META, `exists:${conversationId}`, true);
		const policyState = await this.deps.readPolicyState(conversationId);
		if (!policyState.policy.enabled) {
			throw new Error(`Conversation disabled: ${conversationId}`);
		}
		const content = [input.context?.trim(), input.prompt.trim()]
			.filter((value): value is string => value !== undefined && value.length > 0)
			.join("\n\n");
		if (content.length === 0) {
			throw new Error("Background turn prompt must not be empty");
		}
		const activityId = `${conversationId}:background`;
		const requestId = input.requestId ?? `${activityId}:${randomUUID()}`;
		const working = await this.deps.isConversationWorking(conversationId);
		const midRun = this.activeRunSince(conversationId) !== undefined || working;

		await this.dispatchTurnSubmission({
			activityId,
			...(input.images === undefined || input.images.length === 0
				? {}
				: { backgroundImages: input.images }),
			backgroundPrompt: content,
			conversationId,
			envelopes: [],
			kind: "background",
			midRun,
			...(input.origin === undefined ? {} : { origin: input.origin }),
			requestId,
			whenBusy: "follow-up",
			working,
		});

		const waiter = this.submissionWaiters.get(`${conversationId}\0${requestId}`);
		if (waiter !== undefined) await waiter;

		const stored = (await this.deps.metadata.get(
			NS_SUBMISSION,
			`${conversationId}\0${requestId}`,
		)) as StoredSubmissionState | null;
		if (stored === null || (stored.status !== "answered" && stored.status !== "unanswered")) {
			throw new Error("Background turn did not settle successfully");
		}
		return {
			activityId,
			entryId: stored.entryId ?? requestId,
			requestId,
			submissionRequestId: requestId,
			text: stored.text ?? "",
		};
	}

	private trackSubmission(conversationId: string, requestId: string): void {
		const map = this.activeSubmissions.get(conversationId) ?? new Map();
		map.set(requestId, { startedAtMs: Date.now() });
		this.activeSubmissions.set(conversationId, map);
	}

	private untrackSubmission(conversationId: string, requestId: string): void {
		const map = this.activeSubmissions.get(conversationId);
		if (map === undefined) return;
		map.delete(requestId);
		if (map.size === 0) this.activeSubmissions.delete(conversationId);
	}

	activeRunSince(conversationId: string): number | undefined {
		const map = this.activeSubmissions.get(conversationId);
		if (map === undefined || map.size === 0) return undefined;
		let earliest: number | undefined;
		for (const item of map.values()) {
			if (earliest === undefined || item.startedAtMs < earliest) earliest = item.startedAtMs;
		}
		return earliest;
	}

	settleAdmittedSubmission(
		conversationId: string,
		submissionRequestId: string | undefined,
		preserveReplyState?: boolean,
		joined?: boolean,
	): void {
		if (submissionRequestId === undefined) return;
		try {
			this.deps.options.onSubmissionSettled?.({
				conversationId,
				...(joined === true ? { joined: true } : {}),
				...(preserveReplyState === true ? { preserveReplyState: true } : {}),
				submissionRequestId,
			});
		} catch (error) {
			if (this.deps.isClosed()) return;
			this.deps.logger.error("Failed to settle admitted submission", {
				conversationId,
				error,
				submissionRequestId,
			});
		}
	}
}
