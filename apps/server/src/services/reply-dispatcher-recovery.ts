import { and, asc, eq, lt } from "drizzle-orm";
import { uniq } from "es-toolkit";
import { consumeProactiveMarkers } from "@tsukaima/contracts";
import {
	chatObjects,
	conversations,
	messages,
	replyDispatchIntents,
	type TsukaimaDatabase,
} from "@tsukaima/db";
import type { Logger } from "../logging.ts";
import type { AuditEntry, ChannelHistoryItem } from "@tsukaima/sdk";
import type { ChannelRegistry } from "./channel-registry.ts";
import type { FollowUpIntentStore } from "./follow-up-intents.ts";
import {
	findReconciled,
	isExternalChat,
	type ReconcilePendingResult,
	type RecoverAnswersResult,
	type ReplyDeliveryOutcome,
	type ResolveAnswerFn,
} from "./reply-dispatcher-text.ts";
import type { ReplyExpectation, ReplyExpectationStore } from "./reply-expectations.ts";
import { recoverUnansweredExpectation } from "./turn-failure.ts";

export interface ReplyRecoveryDeps {
	readonly alreadyDispatched: (sessionId: string, entryId: string) => Promise<boolean>;
	readonly answersInFlight: ReadonlySet<string>;
	readonly audit: (event: Omit<AuditEntry, "id" | "occurredAt">) => Promise<void>;
	readonly channels: ChannelRegistry;
	readonly database: () => TsukaimaDatabase | undefined;
	readonly databaseOrThrow: () => TsukaimaDatabase;
	readonly expectations: ReplyExpectationStore;
	readonly followUps: FollowUpIntentStore | undefined;
	readonly handleAnswerOnce: (
		input: {
			readonly conversationId: string;
			readonly entryId: string;
			readonly recovered?: boolean;
			readonly submissionRequestId?: string;
			readonly text: string;
			readonly truncated?: boolean;
		},
		createdAtMs?: number,
	) => Promise<ReplyDeliveryOutcome | undefined>;
	readonly isLegacyIntentReported: () => boolean;
	readonly logger: Logger;
	readonly markLegacyIntentReported: () => void;
	readonly markUncertain: (
		database: TsukaimaDatabase,
		messageId: string,
		sessionId: string,
		reason: string,
		payload?: Record<string, unknown>,
	) => Promise<void>;
	readonly now: () => number;
	readonly pendingGraceMs: number;
	readonly reconcileLookbackMs: number;
	readonly resolveAnswer: ResolveAnswerFn | undefined;
	readonly settleIntent: (
		database: TsukaimaDatabase,
		sessionId: string,
		entryId: string,
	) => Promise<void>;
}

/** Startup and periodic reconciliation; never resends an unconfirmed pending row. */
export async function reconcilePendingDeliveries(
	deps: ReplyRecoveryDeps,
	options: {
		graceMs?: number;
		lookbackMs?: number;
		nowMs?: number;
	} = {},
): Promise<ReconcilePendingResult> {
	const database = deps.database();
	if (database === undefined) return { confirmed: 0, skipped: 0, uncertain: 0 };
	const nowMs = options.nowMs ?? deps.now();
	const graceMs = options.graceMs ?? deps.pendingGraceMs;
	const lookbackMs = options.lookbackMs ?? deps.reconcileLookbackMs;
	const cutoff = new Date(nowMs - graceMs).toISOString();
	const rows = await database
		.select({
			channelId: chatObjects.channelId,
			chatKind: chatObjects.kind,
			contentText: messages.contentText,
			id: messages.id,
			occurredAt: messages.occurredAt,
			platformConversationId: chatObjects.platformConversationId,
			platformMessageId: messages.platformMessageId,
			partsJson: messages.partsJson,
			sessionId: messages.conversationId,
		})
		.from(messages)
		.innerJoin(conversations, eq(conversations.id, messages.conversationId))
		.innerJoin(chatObjects, eq(chatObjects.id, conversations.chatObjectId))
		.where(
			and(
				eq(messages.direction, "outbound"),
				eq(messages.deliveryStatus, "pending"),
				lt(messages.occurredAt, cutoff),
			),
		)
		.orderBy(asc(messages.occurredAt));
	let confirmed = 0;
	let uncertain = 0;
	let skipped = 0;
	for (const row of rows) {
		const chatKind = row.chatKind;
		const channelId = row.channelId;
		const platformConversationId = row.platformConversationId;
		if (!isExternalChat(chatKind) || channelId === null || platformConversationId === null) {
			await deps.markUncertain(database, row.id, row.sessionId, "no destination to reconcile", {
				channelId,
				platformConversationId,
			});
			uncertain += 1;
			continue;
		}
		const adapter = deps.channels.get(channelId);
		if (adapter === undefined || adapter.readHistory === undefined) {
			await deps.markUncertain(
				database,
				row.id,
				row.sessionId,
				"adapter has no read-history capability",
				{ channelId, platformConversationId },
			);
			uncertain += 1;
			continue;
		}
		let history: readonly ChannelHistoryItem[] = [];
		try {
			history = await adapter.readHistory(
				{ channelId, kind: chatKind, platformConversationId },
				{ limit: 50, sinceMs: nowMs - lookbackMs },
			);
		} catch (error) {
			const reason = error instanceof Error ? error.message : String(error);
			deps.logger.warn("pending delivery reconciliation read failed", {
				error: reason,
				messageId: row.id,
			});
			await deps.markUncertain(database, row.id, row.sessionId, reason, {
				channelId,
				platformConversationId,
			});
			uncertain += 1;
			continue;
		}
		const match = findReconciled(history, row.platformMessageId, row.contentText);
		if (match === undefined) {
			await deps.markUncertain(
				database,
				row.id,
				row.sessionId,
				"pending delivery was not confirmed in bounded lookback",
				{ channelId, platformConversationId, lookbackMs },
			);
			uncertain += 1;
			continue;
		}
		await database
			.update(messages)
			.set({
				deliveryStatus: "sent",
				platformMessageId: match.platformMessageId,
				updatedAt: new Date().toISOString(),
			})
			.where(eq(messages.id, row.id));
		await deps.audit({
			action: "message.reconcile-sent",
			payload: {
				platformConversationId,
				platformMessageId: match.platformMessageId,
			},
			result: "ok",
			targetId: row.sessionId,
			targetKind: "session",
		});
		confirmed += 1;
	}
	if (uncertain > 0) {
		deps.logger.warn("pending deliveries reconciled as uncertain", {
			confirmed,
			skipped,
			uncertain,
		});
	} else if (rows.length > 0) {
		deps.logger.debug("pending deliveries reconciled", {
			candidateCount: rows.length,
			confirmed,
			skipped,
			uncertain,
		});
	}
	return { confirmed, skipped, uncertain };
}

/** Replay replies whose turn was admitted but whose answer never reached the outbound transcript. */
export async function recoverUndispatchedAnswers(
	deps: ReplyRecoveryDeps,
): Promise<RecoverAnswersResult> {
	const database = deps.database();
	const resolveAnswer = deps.resolveAnswer;
	if (database === undefined || resolveAnswer === undefined) {
		return { conversations: 0, recovered: 0, skipped: 0 };
	}
	await reportUnrecoverableLegacyIntents(deps, database);
	// Every conversation with a pending expectation, with no recency or count window.
	const conversationIds = await deps.expectations.pendingConversationIds();
	let recovered = 0;
	let skipped = 0;
	for (const sessionId of conversationIds) {
		const [conversation] = await database
			.select({
				channelId: chatObjects.channelId,
				chatKind: chatObjects.kind,
				durableConversationId: conversations.durableConversationId,
			})
			.from(conversations)
			.innerJoin(chatObjects, eq(chatObjects.id, conversations.chatObjectId))
			.where(eq(conversations.id, sessionId))
			.limit(1);
		if (conversation === undefined) continue;
		const durableConversationId = conversation.durableConversationId;
		if (durableConversationId.length === 0) continue;
		// An external answer cannot be sent while its channel is down. Leave the expectation
		// pending (nothing is claimed) so a later sweep retries it instead of losing it.
		if (isExternalChat(conversation.chatKind)) {
			const adapter =
				conversation.channelId === null ? undefined : deps.channels.get(conversation.channelId);
			if (adapter === undefined || adapter.diagnostics().connected !== true) {
				skipped += 1;
				continue;
			}
		}
		const expectations = await deps.expectations.pending(sessionId);
		for (const expectation of expectations) {
			let outcome: "done" | "recovered" | "skipped";
			try {
				outcome = await recoverExpectation(deps, {
					durableConversationId,
					expectation,
					resolveAnswer,
					sessionId,
				});
			} catch (error) {
				// One conversation's failure must not starve every other pending expectation;
				// the row stays pending and a later sweep retries it.
				deps.logger.warn("answer recovery failed for one expectation", {
					conversationId: durableConversationId,
					error: error instanceof Error ? error.message : String(error),
					submissionRequestId: expectation.submissionRequestId,
				});
				outcome = "skipped";
			}
			if (outcome === "recovered") recovered += 1;
			else if (outcome === "skipped") skipped += 1;
		}
	}
	if (recovered > 0 || skipped > 0) {
		deps.logger.debug("answer recovery sweep finished", {
			conversations: conversationIds.length,
			recovered,
			skipped,
		});
	}
	return { conversations: conversationIds.length, recovered, skipped };
}

async function reportUnrecoverableLegacyIntents(
	deps: ReplyRecoveryDeps,
	database: TsukaimaDatabase,
): Promise<void> {
	if (deps.isLegacyIntentReported()) return;
	deps.markLegacyIntentReported();
	const orphans = await database
		.select({ sessionId: replyDispatchIntents.conversationId })
		.from(replyDispatchIntents)
		.where(eq(replyDispatchIntents.state, "claimed"));
	if (orphans.length === 0) return;
	const sessions = uniq(orphans.map((row) => row.sessionId));
	deps.logger.warn(
		"claimed dispatch intents without a reply expectation cannot be replayed safely",
		{ count: orphans.length, sessions: sessions.length },
	);
	await deps.audit({
		action: "message.answer-recovery-unavailable",
		actorKind: "system",
		payload: { conversations: sessions.length, intents: orphans.length },
		reason: "legacy_dispatch_intents_have_no_submission_request_id",
		result: "denied",
		targetId: "reply-dispatch",
		targetKind: "session",
	});
}

async function recoverExpectation(
	deps: ReplyRecoveryDeps,
	input: {
		readonly durableConversationId: string;
		readonly expectation: ReplyExpectation;
		readonly resolveAnswer: ResolveAnswerFn;
		readonly sessionId: string;
	},
): Promise<"done" | "recovered" | "skipped"> {
	const { durableConversationId, expectation, resolveAnswer, sessionId } = input;
	let resolution: Awaited<ReturnType<typeof resolveAnswer>>;
	try {
		resolution = await resolveAnswer(durableConversationId, expectation.submissionRequestId);
	} catch (error) {
		deps.logger.warn("durable submission resolution failed", {
			conversationId: durableConversationId,
			error: error instanceof Error ? error.message : String(error),
			submissionRequestId: expectation.submissionRequestId,
		});
		return "skipped";
	}
	if (resolution.status === "missing") {
		// The expectation is written immediately before the durable commit, so a missing
		// submission is either still in flight or a turn that never started. Only the latter
		// may be abandoned, and the store applies the TTL.
		await deps.expectations.abandonIfStale({
			conversationId: sessionId,
			submissionRequestId: expectation.submissionRequestId,
		});
		return "skipped";
	}
	if (resolution.status === "pending") {
		// Queued behind a busy run, still running, or its answer is not visible yet. Retry on a
		// later sweep; queued turns keep their place in the durable queue.
		return "skipped";
	}
	if (resolution.status === "unanswered") {
		const recovery = await recoverUnansweredExpectation({
			database: deps.databaseOrThrow(),
			expectations: deps.expectations,
			sessionId,
			submissionRequestId: expectation.submissionRequestId,
		});
		if (recovery === "settled") {
			return "done";
		}
		if (recovery === "pending") return "skipped";
		await deps.expectations.settle({
			conversationId: sessionId,
			detail: resolution.reason,
			state: "abandoned",
			submissionRequestId: expectation.submissionRequestId,
		});
		await deps.audit({
			action: "message.answer-recovered",
			actorKind: "system",
			payload: {
				reason: resolution.reason,
				submissionRequestId: expectation.submissionRequestId,
			},
			result: "denied",
			targetId: sessionId,
			targetKind: "session",
		});
		return "skipped";
	}
	// The live turn that owns this answer settles the expectation itself. Leave it pending
	// instead of racing the live delivery; a later sweep sees it settled and stops.
	if (deps.answersInFlight.has(`${durableConversationId}\u0000${resolution.entryId}`)) {
		return "skipped";
	}
	await deps.expectations.recordAnswer({
		conversationId: sessionId,
		durableEntryId: resolution.entryId,
		submissionRequestId: expectation.submissionRequestId,
	});
	if (await deps.alreadyDispatched(sessionId, resolution.entryId)) {
		await deps.settleIntent(deps.databaseOrThrow(), sessionId, resolution.entryId);
		await deps.expectations.settle({
			conversationId: sessionId,
			durableEntryId: resolution.entryId,
			state: "settled",
			submissionRequestId: expectation.submissionRequestId,
		});
		return "done";
	}
	const background = expectation.kind === "background";
	const consumed = background ? consumeProactiveMarkers(resolution.text) : undefined;
	// The plugin suppresses the whole turn whenever a proactive marker is present, even when
	// some text remains after it. Recovery must make the same decision instead of sending a
	// fragment the original process deliberately withheld.
	if (background && consumed?.marker !== undefined) {
		// A schedule-later marker is a durable obligation, not silence. Hand it back to the
		// originating plugin before settling; if that handoff cannot be persisted, leave the
		// expectation pending so a later sweep retries instead of silently dropping it.
		if (consumed.marker === "schedule-later") {
			if (expectation.sourcePluginId === null || expectation.sourceFollowUpKind === null) {
				await deps.expectations.settle({
					conversationId: sessionId,
					detail: "marker_schedule-later_missing_plugin_origin",
					durableEntryId: resolution.entryId,
					state: "abandoned",
					submissionRequestId: expectation.submissionRequestId,
				});
				await deps.audit({
					action: "message.answer-recovered",
					actorKind: "system",
					payload: {
						entryId: resolution.entryId,
						reason: "missing_plugin_origin",
						submissionRequestId: expectation.submissionRequestId,
					},
					result: "denied",
					targetId: sessionId,
					targetKind: "session",
				});
				return "skipped";
			}
			const followUps = deps.followUps;
			if (followUps === undefined) return "skipped";
			try {
				await followUps.record({
					conversationId: sessionId,
					delayMs: consumed.scheduleLaterMs ?? 30 * 60_000,
					followUpKind: expectation.sourceFollowUpKind,
					pluginId: expectation.sourcePluginId,
					...(expectation.sourceTaskId === null ? {} : { sourceTaskId: expectation.sourceTaskId }),
					submissionRequestId: expectation.submissionRequestId,
				});
			} catch (error) {
				deps.logger.warn("recovered follow-up intent could not be recorded", {
					conversationId: durableConversationId,
					error: error instanceof Error ? error.message : String(error),
					pluginId: expectation.sourcePluginId,
					submissionRequestId: expectation.submissionRequestId,
				});
				return "skipped";
			}
			await deps.expectations.settle({
				conversationId: sessionId,
				detail: "marker_schedule-later",
				durableEntryId: resolution.entryId,
				state: "suppressed",
				submissionRequestId: expectation.submissionRequestId,
			});
			await deps.audit({
				action: "message.answer-recovered",
				actorKind: "system",
				payload: {
					entryId: resolution.entryId,
					reason: "marker_schedule-later",
					submissionRequestId: expectation.submissionRequestId,
				},
				result: "ok",
				targetId: sessionId,
				targetKind: "session",
			});
			return "recovered";
		}
		// Skip and lurk markers are deliberate silence with no follow-up obligation.
		await deps.expectations.settle({
			conversationId: sessionId,
			detail: `marker_${consumed.marker}`,
			durableEntryId: resolution.entryId,
			state: "suppressed",
			submissionRequestId: expectation.submissionRequestId,
		});
		await deps.audit({
			action: "message.answer-recovered",
			actorKind: "system",
			payload: {
				entryId: resolution.entryId,
				reason: `marker_${consumed.marker}`,
				submissionRequestId: expectation.submissionRequestId,
			},
			result: "denied",
			targetId: sessionId,
			targetKind: "session",
		});
		return "skipped";
	}
	const text = consumed?.text ?? resolution.text;
	if (text.length === 0) {
		await deps.expectations.settle({
			conversationId: sessionId,
			detail: "empty_output",
			durableEntryId: resolution.entryId,
			state: "suppressed",
			submissionRequestId: expectation.submissionRequestId,
		});
		return "skipped";
	}
	const outcome = await deps.handleAnswerOnce(
		{
			conversationId: durableConversationId,
			entryId: resolution.entryId,
			recovered: true,
			submissionRequestId: expectation.submissionRequestId,
			text,
			...(resolution.truncated === true ? { truncated: true } : {}),
		},
		expectation.createdAtMs,
	);
	if (outcome?.deliveryStatus === "sent") {
		await deps.expectations.settle({
			conversationId: sessionId,
			durableEntryId: resolution.entryId,
			state: "settled",
			submissionRequestId: expectation.submissionRequestId,
		});
		await deps.audit({
			action: "message.answer-recovered",
			actorKind: "system",
			payload: { entryId: resolution.entryId },
			result: "ok",
			targetId: sessionId,
			targetKind: "session",
		});
		deps.logger.info("undispatched answer recovered", {
			conversationId: durableConversationId,
			entryId: resolution.entryId,
			sessionId,
		});
		return "recovered";
	}
	// Any terminal dispatch outcome (sent, failed, uncertain, suppressed, duplicate) settles
	// the expectation: the outbound row's `deliveryStatus` carries the truth from here on.
	// Retrying would risk a second send, which at-most-once delivery forbids.
	await deps.expectations.settle({
		conversationId: sessionId,
		...(outcome?.reason === undefined ? {} : { detail: outcome.reason }),
		durableEntryId: resolution.entryId,
		state: outcome?.deliveryStatus === "suppressed" ? "suppressed" : "settled",
		submissionRequestId: expectation.submissionRequestId,
	});
	await deps.audit({
		action: "message.answer-recovered",
		actorKind: "system",
		payload: { entryId: resolution.entryId, status: outcome?.deliveryStatus ?? "missing" },
		...(outcome?.reason === undefined ? {} : { reason: outcome.reason }),
		result: "denied",
		targetId: sessionId,
		targetKind: "session",
	});
	return "skipped";
}
