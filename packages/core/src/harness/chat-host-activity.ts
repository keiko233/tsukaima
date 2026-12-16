import type { ModelMessage } from "@tanstack/ai";
import type { HarnessSession, JoinContext, TurnAdditions } from "@tanstack/ai-harness";
import type { MetadataStore } from "@tanstack/ai-persistence";
import {
	type ConversationPolicy,
	type MessageEnvelope,
	messagePartsText,
} from "@tsukaima/contracts";
import { shouldCloseActivityWindow } from "../activity-window.ts";
import type { BusyArbitrationResult } from "../busy-arbiter.ts";
import { TURN_CONTEXT_SECTION_PREFIX, renderTurnContextBlock } from "../context.ts";
import { type ConversationExecutionLock, withConversationLock } from "../execution-lock.ts";
import type { CoreLogger } from "../logger.ts";
import { busyDisposition, directFlushDecision } from "../output-pacing.ts";
import {
	NS_META,
	NS_RECEIPT,
	NS_WINDOW,
	envelopeObservedAtMs,
	envelopesForArbitration as formatEnvelopesForArbitration,
	toStoredEnvelope as buildStoredEnvelope,
	withTimeout,
	type ActivityWindowState,
	type MessageReceiptState,
	type StoredEnvelope,
	type StoredThreadPolicyState,
	type TurnControl,
} from "./chat-host-helpers.ts";
import {
	activitySubmissionRequestId,
	type ActivityWindowEvent,
	type AppendConversationInput,
	type AppendConversationResult,
	type DurableConversationHostOptions,
} from "./chat-host-types.ts";
import type { DispatchTurnSubmissionInput } from "./chat-host-turn-dispatch.ts";
import type { RunTrackState } from "./run-track-state.ts";

export interface ChatHostActivityDeps {
	readonly activeRunSince: (conversationId: string) => number | undefined;
	readonly appendNativeEnvelope: (
		conversationId: string,
		envelope: StoredEnvelope,
		activityId?: string,
	) => Promise<"duplicate" | "observed">;
	readonly dispatchTurnSubmission: (input: DispatchTurnSubmissionInput) => Promise<string>;
	readonly executionLock: ConversationExecutionLock;
	readonly getActiveRun: (conversationId: string) => RunTrackState | undefined;
	readonly getSession: (conversationId: string) => HarnessSession | undefined;
	readonly isClosed: () => boolean;
	readonly isConversationWorking: (conversationId: string) => Promise<boolean>;
	readonly logger: CoreLogger;
	readonly markNativeJoinContext: (operationId: string) => void;
	readonly metadata: MetadataStore;
	readonly nativeEnvelopeIds: (threadId: string) => Promise<readonly string[]>;
	readonly openSession: (conversationId: string) => Promise<HarnessSession>;
	readonly options: DurableConversationHostOptions;
	readonly policy: ConversationPolicy;
	readonly readPolicyState: (conversationId: string) => Promise<StoredThreadPolicyState>;
	readonly steerGraceMs: number;
	readonly turnControlsForOperation: (
		threadId: string,
		operationId: string,
		joinedInputIds?: readonly string[],
		messages?: readonly ModelMessage[],
	) => Promise<TurnControl | undefined>;
}

export class ChatHostActivityCoordinator {
	private readonly activityTimers = new Map<string, { timer: ReturnType<typeof setTimeout> }>();
	private readonly activityFlushes = new Set<string>();
	private readonly pendingFlushes = new Set<Promise<void>>();
	private readonly busyHolds = new Map<
		string,
		{
			envelopeCount: number;
			since: number;
			timer?: ReturnType<typeof setTimeout>;
			updatedAt: number;
		}
	>();
	private readonly interruptTimes = new Map<string, number[]>();
	private readonly deps: ChatHostActivityDeps;

	constructor(deps: ChatHostActivityDeps) {
		this.deps = deps;
	}

	async append(input: AppendConversationInput): Promise<AppendConversationResult> {
		return withConversationLock(
			input.conversationId,
			() => this.appendLocked(input),
			this.deps.executionLock,
		);
	}

	private async appendAmbient(input: AppendConversationInput): Promise<AppendConversationResult> {
		const conversationId = input.conversationId;
		const storedEnvelope = buildStoredEnvelope(input.envelope, input);
		const observed = await this.deps.appendNativeEnvelope(
			conversationId,
			storedEnvelope,
			`${conversationId}:observed`,
		);
		return {
			activityId: `${conversationId}:observed`,
			deduplicated: observed === "duplicate",
			messageId: input.envelope.id,
			status: observed,
		};
	}

	private async appendLocked(input: AppendConversationInput): Promise<AppendConversationResult> {
		if (this.deps.isClosed()) throw new Error("Conversation host is closed");
		const conversationId = input.conversationId;
		if (input.classification === "ambient") return this.appendAmbient(input);
		await this.deps.metadata.set(NS_META, `exists:${conversationId}`, true);

		const receiptKey = `${conversationId}\0${input.envelope.id}`;
		const existingReceipt = (await this.deps.metadata.get(
			NS_RECEIPT,
			receiptKey,
		)) as MessageReceiptState | null;
		if (existingReceipt !== null) {
			this.deps.logger.debug("Conversation message deduplicated", {
				activityId: existingReceipt.activityId,
				conversationId,
				messageId: existingReceipt.messageId,
			});
			return {
				activityId: existingReceipt.activityId,
				deduplicated: true,
				messageId: existingReceipt.messageId,
				status: "duplicate",
			};
		}

		const policyState = await this.deps.readPolicyState(conversationId);
		const policy = policyState.policy;
		if (!policy.enabled) throw new Error(`Conversation disabled: ${conversationId}`);
		const pacing = policy.pacing;
		const isolated = input.isolated === true;
		const activityId = isolated
			? `${conversationId}:activity:${input.envelope.id}`
			: `${conversationId}:activity`;

		const existingWindow = isolated
			? null
			: ((await this.deps.metadata.get(NS_WINDOW, conversationId)) as ActivityWindowState | null);
		const envelopes: StoredEnvelope[] = existingWindow?.envelopes ?? [];
		const shouldOpen = existingWindow === null || existingWindow.status !== "collecting";
		const storedEnvelope = buildStoredEnvelope(input.envelope, input);
		const nextEnvelopes = shouldOpen ? [storedEnvelope] : [...envelopes, storedEnvelope];

		const firstMessageAtMs = envelopeObservedAtMs(nextEnvelopes[0]) ?? input.submittedAtMs;
		const latestMessageAtMs = envelopeObservedAtMs(nextEnvelopes.at(-1)) ?? input.submittedAtMs;
		const messageText = messagePartsText(input.envelope.parts);

		const directFlush = directFlushDecision({
			classification: input.classification ?? "direct",
			pacing,
			previousMessageAtMs: shouldOpen ? undefined : envelopeObservedAtMs(envelopes.at(-1)),
			submittedAtMs: input.submittedAtMs,
			text: messageText,
		});
		const longMessage =
			!pacing.directFlushEnabled && messageText.length >= pacing.burstLongMessageThreshold;
		const windowClosed = shouldCloseActivityWindow(
			firstMessageAtMs,
			input.submittedAtMs,
			pacing,
			latestMessageAtMs,
		);
		const burstWantsSubmit =
			input.collectOnly !== true &&
			(nextEnvelopes.length >= pacing.burstMaxMessages ||
				directFlush.flush ||
				longMessage ||
				windowClosed);

		const arbitrationEnabled =
			policy.sidechat.enabled && this.deps.options.busyArbiter !== undefined;
		const forceSubmit = input.forceSubmit === true || isolated;
		let shouldSubmit = forceSubmit || burstWantsSubmit;

		if (
			shouldSubmit &&
			!forceSubmit &&
			!windowClosed &&
			nextEnvelopes.length < pacing.burstMaxMessages &&
			policy.gate.enabled &&
			policy.gate.burstCompletion &&
			this.deps.options.conversationGate !== undefined &&
			input.submittedAtMs - firstMessageAtMs < pacing.burstMaxWaitMs
		) {
			const gateDecision = await this.deps.options.conversationGate.decideBurstCompletion({
				conversationId,
				elapsedMs: Math.max(0, input.submittedAtMs - firstMessageAtMs),
				envelopeCount: nextEnvelopes.length,
				messages: nextEnvelopes.map((env) =>
					messagePartsText((env as unknown as MessageEnvelope).parts),
				),
				policy: policy.gate,
			});
			if (gateDecision.decision === "WAIT") shouldSubmit = false;
		}

		const working = await this.deps.isConversationWorking(conversationId);
		if (shouldSubmit && !forceSubmit && arbitrationEnabled && working) {
			shouldSubmit = false;
		}

		const activeSinceMs = this.deps.activeRunSince(conversationId);
		const midRun = activeSinceMs !== undefined || working;
		const disposition = busyDisposition(activeSinceMs, input.submittedAtMs, this.deps.steerGraceMs);
		const whenBusy: "follow-up" | "steer" =
			(isolated ? "follow-up" : input.whenBusy) ??
			(disposition === "steer"
				? policy.steerWhenBusy === "steer"
					? "steer"
					: "follow-up"
				: "follow-up");

		if (shouldSubmit && !isolated) this.clearActivityTimer(conversationId);

		await this.deps.metadata.set(NS_RECEIPT, receiptKey, {
			acceptedAtMs: input.submittedAtMs,
			activityId,
			messageId: input.envelope.id,
		} satisfies MessageReceiptState);

		if (!isolated) {
			await this.deps.metadata.set(NS_WINDOW, conversationId, {
				closedAtMs: shouldSubmit ? Date.now() : null,
				envelopes: nextEnvelopes,
				openedAtMs: shouldOpen ? input.submittedAtMs : existingWindow.openedAtMs,
				status: shouldSubmit ? "submitted" : "collecting",
			} satisfies ActivityWindowState);
		}

		if (shouldOpen) {
			this.emitActivityEvent({
				activityId,
				conversationId,
				envelopeCount: nextEnvelopes.length,
				type: "opened",
			});
		}

		const requestId = input.requestId ?? activitySubmissionRequestId(activityId, input.envelope.id);

		if (!shouldSubmit) {
			this.scheduleActivityFlush(conversationId, pacing.burstSettleMs);
			return {
				activityId,
				deduplicated: false,
				messageId: input.envelope.id,
				status: "queued",
			};
		}

		const status = await this.deps.dispatchTurnSubmission({
			activityId,
			conversationId,
			envelopes: nextEnvelopes,
			kind: "chat",
			midRun,
			requestId,
			whenBusy,
			working,
		});

		this.emitActivityEvent({
			activityId,
			conversationId,
			envelopeCount: nextEnvelopes.length,
			type: "closed",
		});

		return {
			activityId,
			deduplicated: false,
			messageId: input.envelope.id,
			status,
		};
	}

	async handleNativeJoin(ctx: JoinContext): Promise<TurnAdditions | undefined> {
		const threadId = ctx.session.threadId;
		const provider = this.deps.options.contextProvider;
		if (provider?.renderTurnContext === undefined) return undefined;
		const control = await this.deps.turnControlsForOperation(
			threadId,
			ctx.operationId,
			ctx.inputs.map((input) => input.inputId),
		);
		if (control === undefined) return undefined;
		const sections = await provider.renderTurnContext({
			conversationId: threadId,
			inputs: control.inputs,
			nativeEnvelopeIds: await this.deps.nativeEnvelopeIds(threadId),
			nowMs: Date.now(),
			triggers: control.triggers,
		});
		this.deps.markNativeJoinContext(ctx.operationId);
		const content = renderTurnContextBlock(
			sections.map((section) => ({
				key: `${TURN_CONTEXT_SECTION_PREFIX}${section.key}`,
				text: section.text,
			})),
		);
		return content === undefined ? undefined : { ephemeral: [{ content, role: "user" }] };
	}

	async flushActivityWindow(conversationId: string): Promise<ActivityWindowEvent | undefined> {
		let emitted: ActivityWindowEvent | undefined;
		await withConversationLock(
			conversationId,
			async () => {
				emitted = await this.flushActivityLocked(conversationId);
			},
			this.deps.executionLock,
		);
		return emitted;
	}

	scheduleActivityFlushAfter(conversationId: string, delayMs: number): void {
		this.scheduleActivityFlush(conversationId, Math.max(0, delayMs));
	}

	scheduleActivityFlush(
		conversationId: string,
		delayMs = this.deps.policy.pacing.burstSettleMs,
	): void {
		this.clearActivityTimer(conversationId);
		const timer = setTimeout(() => {
			this.activityTimers.delete(conversationId);
			if (this.deps.isClosed()) return;
			const flushing = this.flushActivity(conversationId).catch((error: unknown) => {
				if (this.deps.isClosed()) return;
				this.deps.logger.error("Failed to flush activity window", { conversationId, error });
			});
			this.pendingFlushes.add(flushing);
			void flushing.finally(() => this.pendingFlushes.delete(flushing));
		}, delayMs);
		timer.unref?.();
		this.activityTimers.set(conversationId, { timer });
	}

	clearActivityTimer(conversationId: string): void {
		const scheduled = this.activityTimers.get(conversationId);
		if (scheduled === undefined) return;
		clearTimeout(scheduled.timer);
		this.activityTimers.delete(conversationId);
	}

	private async flushActivity(conversationId: string): Promise<void> {
		if (this.deps.isClosed()) return;
		if (this.activityFlushes.has(conversationId)) return;
		this.activityFlushes.add(conversationId);
		try {
			await withConversationLock(
				conversationId,
				() => this.flushActivityLocked(conversationId),
				this.deps.executionLock,
			);
		} finally {
			this.activityFlushes.delete(conversationId);
		}
	}

	private async flushActivityLocked(
		conversationId: string,
	): Promise<ActivityWindowEvent | undefined> {
		if (this.deps.isClosed()) return undefined;
		const window = (await this.deps.metadata.get(
			NS_WINDOW,
			conversationId,
		)) as ActivityWindowState | null;
		if (window === null || window.status !== "collecting" || window.envelopes.length === 0) {
			return undefined;
		}
		const policyState = await this.deps.readPolicyState(conversationId);
		const policy = policyState.policy;
		if (!policy.enabled) return undefined;

		const envelopes = window.envelopes;
		const activityId = `${conversationId}:activity`;
		const now = Date.now();
		const working = await this.deps.isConversationWorking(conversationId);
		const arbitrationEnabled =
			policy.sidechat.enabled && this.deps.options.busyArbiter !== undefined;

		if (
			!working &&
			policy.gate.enabled &&
			policy.gate.burstCompletion &&
			this.deps.options.conversationGate !== undefined &&
			envelopes.length < policy.pacing.burstMaxMessages &&
			now - window.openedAtMs < policy.pacing.burstMaxWaitMs
		) {
			const gateDecision = await this.deps.options.conversationGate.decideBurstCompletion({
				conversationId,
				elapsedMs: Math.max(0, now - window.openedAtMs),
				envelopeCount: envelopes.length,
				messages: envelopes.map((env) =>
					messagePartsText((env as unknown as MessageEnvelope).parts),
				),
				policy: policy.gate,
			});
			if (gateDecision.decision === "WAIT") {
				const remaining = Math.max(1, policy.pacing.burstMaxWaitMs - (now - window.openedAtMs));
				this.scheduleActivityFlush(
					conversationId,
					Math.min(policy.pacing.burstSettleMs, remaining),
				);
				return undefined;
			}
		}

		let whenBusy: "follow-up" | "steer" =
			busyDisposition(this.deps.activeRunSince(conversationId), now, this.deps.steerGraceMs) ===
				"steer" && policy.steerWhenBusy === "steer"
				? "steer"
				: "follow-up";
		let isWorkingNow = working;
		const midRun = this.deps.activeRunSince(conversationId) !== undefined || working;

		if (working && arbitrationEnabled) {
			const hold = this.busyHolds.get(conversationId);
			const holdExpired = hold !== undefined && now - hold.since >= policy.sidechat.maxHoldMs;
			if (holdExpired) {
				this.clearBusyHold(conversationId);
				whenBusy = "follow-up";
			} else {
				const runAgeMs = now - (this.deps.activeRunSince(conversationId) ?? now);
				const result =
					runAgeMs < policy.sidechat.minRunAgeMs
						? undefined
						: await this.arbitrateBusy(conversationId, envelopes, policy);
				const decision = result?.decision ?? "wait";
				if (decision === "interrupt") {
					if (this.canInterrupt(conversationId, policy.sidechat.maxInterruptsPerMinute, now)) {
						const aborted = await this.abortWorkingRun(conversationId);
						if (!aborted) {
							this.holdBusyWindow(conversationId, envelopes.length, now, policy);
							return undefined;
						}
						isWorkingNow = false;
						this.recordInterrupt(conversationId, now);
						try {
							await this.deps.options.onRunInterrupted?.({ conversationId });
						} catch (error) {
							this.deps.logger.warn("Run interrupt observer failed", { conversationId, error });
						}
						this.clearBusyHold(conversationId);
						whenBusy = "follow-up";
					} else {
						this.holdBusyWindow(conversationId, envelopes.length, now, policy);
						return undefined;
					}
				} else if (decision === "steer") {
					whenBusy = "steer";
					this.clearBusyHold(conversationId);
				} else {
					this.holdBusyWindow(conversationId, envelopes.length, now, policy);
					return undefined;
				}
			}
		} else if (!working) {
			this.clearBusyHold(conversationId);
		}

		await this.deps.metadata.set(NS_WINDOW, conversationId, {
			closedAtMs: Date.now(),
			envelopes,
			openedAtMs: window.openedAtMs,
			status: "submitted",
		} satisfies ActivityWindowState);

		const requestId = activitySubmissionRequestId(activityId, envelopes[0]?.id ?? "window");
		await this.deps.dispatchTurnSubmission({
			activityId,
			conversationId,
			envelopes,
			kind: "chat",
			midRun,
			requestId,
			whenBusy,
			working: isWorkingNow,
		});

		const closedEvent: ActivityWindowEvent = {
			activityId,
			conversationId,
			envelopeCount: envelopes.length,
			type: "closed",
		};
		this.emitActivityEvent(closedEvent);
		return closedEvent;
	}

	async resumeActivityWindow(conversationId: string): Promise<void> {
		const window = (await this.deps.metadata.get(
			NS_WINDOW,
			conversationId,
		)) as ActivityWindowState | null;
		if (window === null || window.status !== "collecting" || window.envelopes.length === 0) {
			return;
		}
		const policyState = await this.deps.readPolicyState(conversationId);
		const latest = envelopeObservedAtMs(window.envelopes.at(-1)) ?? window.openedAtMs;
		const remainingMs = policyState.policy.pacing.burstSettleMs - (Date.now() - latest);
		this.scheduleActivityFlush(conversationId, Math.max(0, remainingMs));
	}

	private async arbitrateBusy(
		conversationId: string,
		envelopes: readonly StoredEnvelope[],
		policy: ConversationPolicy,
	): Promise<BusyArbitrationResult | undefined> {
		const arbiter = this.deps.options.busyArbiter;
		if (arbiter === undefined) return undefined;
		const activeRun = this.deps.getActiveRun(conversationId);
		const input = {
			conversationId,
			partialAnswer: activeRun?.partialText ?? "",
			pendingText: formatEnvelopesForArbitration(envelopes),
			policy,
			runAgeMs: Date.now() - (this.deps.activeRunSince(conversationId) ?? Date.now()),
			runningRequest: activeRun?.runningRequest ?? "",
			toolsActive: (activeRun?.tools.size ?? 0) > 0,
			turns: activeRun?.turns ?? 0,
		};
		return withTimeout(
			Promise.resolve()
				.then(() => arbiter(input))
				.catch(() => undefined),
			Math.max(100, policy.sidechat.timeoutMs) + 250,
			undefined,
		);
	}

	private async abortWorkingRun(conversationId: string): Promise<boolean> {
		const session = await this.deps.openSession(conversationId).catch(() => undefined);
		if (session === undefined) return false;
		try {
			await session.cancel();
			await session.whenIdle({ signal: AbortSignal.timeout(5_000) });
			return true;
		} catch {
			return false;
		}
	}

	private holdBusyWindow(
		conversationId: string,
		envelopeCount: number,
		nowMs: number,
		policy: ConversationPolicy,
	): void {
		const existing = this.busyHolds.get(conversationId);
		if (existing !== undefined) {
			existing.envelopeCount = envelopeCount;
			existing.updatedAt = nowMs;
			return;
		}
		const hold: {
			envelopeCount: number;
			since: number;
			timer?: ReturnType<typeof setTimeout>;
			updatedAt: number;
		} = { envelopeCount, since: nowMs, updatedAt: nowMs };
		this.busyHolds.set(conversationId, hold);
		const timer = setTimeout(() => {
			if (this.deps.isClosed() || this.busyHolds.get(conversationId) !== hold) return;
			this.scheduleActivityFlush(conversationId, 0);
		}, policy.sidechat.maxHoldMs);
		timer.unref?.();
		hold.timer = timer;

		const session = this.deps.getSession(conversationId);
		if (session !== undefined) {
			void session
				.whenIdle()
				.then(() => {
					if (this.deps.isClosed() || this.busyHolds.get(conversationId) !== hold) return;
					this.busyHolds.delete(conversationId);
					this.scheduleActivityFlush(conversationId, 0);
				})
				.catch(() => undefined);
		}
	}

	clearBusyHold(conversationId: string): void {
		const hold = this.busyHolds.get(conversationId);
		if (hold?.timer !== undefined) clearTimeout(hold.timer);
		this.busyHolds.delete(conversationId);
	}

	private canInterrupt(conversationId: string, limit: number, nowMs: number): boolean {
		if (limit <= 0) return false;
		const recent = (this.interruptTimes.get(conversationId) ?? []).filter(
			(ts) => nowMs - ts < 60_000,
		);
		this.interruptTimes.set(conversationId, recent);
		return recent.length < limit;
	}

	private recordInterrupt(conversationId: string, nowMs: number): void {
		const recent = (this.interruptTimes.get(conversationId) ?? []).filter(
			(ts) => nowMs - ts < 60_000,
		);
		recent.push(nowMs);
		this.interruptTimes.set(conversationId, recent);
	}

	private emitActivityEvent(event: ActivityWindowEvent): void {
		try {
			this.deps.options.onActivityEvent?.(event);
		} catch (error) {
			this.deps.logger.error("Activity event callback failed", {
				activityId: event.activityId,
				conversationId: event.conversationId,
				error,
				type: event.type,
			});
		}
	}

	disposeConversation(conversationId: string): void {
		this.clearActivityTimer(conversationId);
		this.clearBusyHold(conversationId);
		this.activityFlushes.delete(conversationId);
		this.interruptTimes.delete(conversationId);
	}

	async close(): Promise<void> {
		for (const scheduled of this.activityTimers.values()) clearTimeout(scheduled.timer);
		this.activityTimers.clear();
		for (const hold of this.busyHolds.values()) {
			if (hold.timer !== undefined) clearTimeout(hold.timer);
		}
		this.busyHolds.clear();
		await Promise.allSettled(Array.from(this.pendingFlushes));
	}
}
