import { afterEach, describe, expect, test } from "bun:test";
import { promises as fs } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDrizzleMetadataStore, type ConversationAnswer } from "@tsukaima/core";
import { and, eq } from "drizzle-orm";
import {
	chatObjects,
	conversations,
	messages,
	replyDispatchExpectations,
	replyDispatchIntents,
} from "@tsukaima/db";
import { createApp } from "../src/app.ts";

const directories: string[] = [];

afterEach(async () => {
	await Promise.all(
		directories.splice(0).map((directory) => fs.rm(directory, { force: true, recursive: true })),
	);
});

async function createHarness() {
	const directory = await fs.mkdtemp(join(tmpdir(), "tsukaima-reply-recovery-"));
	directories.push(directory);
	const { lifecycle } = createApp({
		TSUKAIMA_DATA_DIR: directory,
		TSUKAIMA_PORT: "7420",
		TSUKAIMA_WEB_ORIGIN: "http://127.0.0.1:7421",
	});
	await lifecycle.start();
	const database = lifecycle.domainDatabase;
	if (database === undefined) throw new Error("Domain database is not ready");
	await database.insert(chatObjects).values({
		channelId: null,
		id: "chat-1",
		kind: "webui",
		platformConversationId: null,
		title: "Synthetic WebUI chat",
	});
	await database.insert(conversations).values({
		channelId: null,
		chatObjectId: "chat-1",
		durableConversationId: "durable-1",
		id: "session-1",
		isReceiving: 1,
		kind: "webui",
		platformConversationId: null,
		title: "Synthetic WebUI session",
	});
	return { database, lifecycle };
}

const answer = (input: {
	readonly entryId: string;
	readonly recovered?: boolean;
	readonly text: string;
}): ConversationAnswer => ({
	conversationId: "durable-1",
	entryId: input.entryId,
	...(input.recovered === true ? { recovered: true } : {}),
	text: input.text,
});

/** A durable outbound row as a delivered narration or tool send would have left it. */
async function insertDelivered(
	database: NonNullable<Awaited<ReturnType<typeof createHarness>>["database"]>,
	input: {
		readonly id: string;
		readonly runId?: string;
		readonly text: string;
		readonly at: string;
	},
): Promise<void> {
	await database.insert(messages).values({
		chatObjectId: "chat-1",
		contentText: input.text,
		conversationId: "session-1",
		deliveryStatus: "sent",
		direction: "outbound",
		id: input.id,
		ingestedAt: input.at,
		kind: "webui",
		occurredAt: input.at,
		...(input.runId === undefined ? {} : { runId: input.runId }),
		seq: 0,
		senderDisplayName: "Tsukaima",
		senderExternalId: "tsukaima",
		updatedAt: input.at,
	});
}

async function outboundFor(
	database: NonNullable<Awaited<ReturnType<typeof createHarness>>["database"]>,
	entryId: string,
): Promise<number> {
	const rows = await database
		.select({ id: messages.id })
		.from(messages)
		.where(
			and(
				eq(messages.conversationId, "session-1"),
				eq(messages.direction, "outbound"),
				eq(messages.durableEntryId, entryId),
			),
		);
	return rows.length;
}

describe("reply dispatcher recovery", () => {
	test("a terminal failure follows working notices but not substantive narration", async () => {
		const { database, lifecycle } = await createHarness();
		try {
			const firstRequest = "synthetic-visible-submission";
			lifecycle.replyDispatcher.beginTurn("durable-1");
			await lifecycle.replyDispatcher.handleNarration({
				conversationId: "durable-1",
				kind: "tool-preamble",
				narrationId: "synthetic-visible-narration",
				text: "Synthetic visible progress",
				toolNames: ["synthetic_tool"],
			});
			expect(
				await lifecycle.replyDispatcher.handleTurnFailure({
					conversationId: "durable-1",
					reason: "answer_has_no_text",
					submissionRequestId: firstRequest,
				}),
			).toBeUndefined();
			expect(await outboundFor(database, `failure:${firstRequest}`)).toBe(0);

			const secondRequest = "synthetic-working-submission";
			lifecycle.replyDispatcher.beginTurn("durable-1");
			await lifecycle.replyDispatcher.handleNarration({
				conversationId: "durable-1",
				kind: "progress",
				narrationId: "synthetic-working-narration",
				progressKind: "working",
				text: "Synthetic working notice",
				toolNames: [],
			});
			expect(
				(
					await lifecycle.replyDispatcher.handleTurnFailure({
						conversationId: "durable-1",
						reason: "answer_has_no_text",
						submissionRequestId: secondRequest,
					})
				)?.deliveryStatus,
			).toBe("sent");
		} finally {
			await lifecycle.stop();
		}
	});

	test("a dispatched turn failure settles recovery without sending a duplicate", async () => {
		const { database, lifecycle } = await createHarness();
		try {
			const submissionRequestId = "synthetic-failed-submission";
			const now = Date.now();
			await createDrizzleMetadataStore(database).set(
				"tsukaima:chat:submission",
				`durable-1\0${submissionRequestId}`,
				{
					activityId: "durable-1:activity",
					kind: "chat",
					reason: "answer_has_no_text",
					status: "unanswered",
				},
			);
			await database.insert(replyDispatchExpectations).values({
				conversationId: "session-1",
				createdAtMs: now,
				kind: "chat",
				state: "pending",
				submissionRequestId,
				updatedAtMs: now,
			});
			const outcome = await lifecycle.replyDispatcher.handleTurnFailure({
				conversationId: "durable-1",
				reason: "synthetic model failure",
				submissionRequestId,
			});
			expect(outcome?.deliveryStatus).toBe("sent");
			await database
				.update(messages)
				.set({ deliveryStatus: "pending" })
				.where(eq(messages.durableEntryId, `failure:${submissionRequestId}`));
			const [expectation] = await database
				.select()
				.from(replyDispatchExpectations)
				.where(eq(replyDispatchExpectations.submissionRequestId, submissionRequestId));
			if (expectation === undefined) throw new Error("reply expectation missing");
			await database
				.update(replyDispatchExpectations)
				.set({ state: "pending" })
				.where(eq(replyDispatchExpectations.submissionRequestId, submissionRequestId));
			const recovered = await lifecycle.replyDispatcher.recoverUndispatchedAnswers();
			expect(recovered).toEqual({ conversations: 1, recovered: 0, skipped: 1 });
			expect((await lifecycle.replyExpectations.get("session-1", submissionRequestId))?.state).toBe(
				"pending",
			);
			await database
				.update(messages)
				.set({ deliveryStatus: "sent" })
				.where(eq(messages.durableEntryId, `failure:${submissionRequestId}`));
			expect(await lifecycle.replyDispatcher.recoverUndispatchedAnswers()).toEqual({
				conversations: 1,
				recovered: 0,
				skipped: 0,
			});
			expect(await lifecycle.replyDispatcher.recoverUndispatchedAnswers()).toEqual({
				conversations: 0,
				recovered: 0,
				skipped: 0,
			});
			const [after] = await database
				.select()
				.from(replyDispatchExpectations)
				.where(eq(replyDispatchExpectations.submissionRequestId, submissionRequestId));
			expect(after?.state).toBe("settled");
			expect(after?.lastDetail).toBe("turn_failure_sent");
			const intents = await database
				.select()
				.from(replyDispatchIntents)
				.where(eq(replyDispatchIntents.conversationId, "session-1"));
			expect(intents).toHaveLength(1);
			expect(intents[0]?.durableEntryId).toBe(`failure:${submissionRequestId}`);
			expect(await outboundFor(database, `failure:${submissionRequestId}`)).toBe(1);
		} finally {
			await lifecycle.stop();
		}
	});

	test("a recovered answer does not repeat text the turn already delivered before a restart", async () => {
		const { database, lifecycle } = await createHarness();
		try {
			const now = new Date().toISOString();
			// The live turn delivered this narration, then the process restarted: the in-memory
			// turn state is gone, but the durable outbound row is still there.
			await insertDelivered(database, {
				at: now,
				id: "delivered-narration",
				text: "checking the gateway now",
			});
			const since = Date.parse(now) - 60_000;
			const outcome = await lifecycle.replyDispatcher.handleAnswerOnce(
				answer({ entryId: "recovered-final", recovered: true, text: "checking the gateway now" }),
				since,
			);
			expect(outcome).toMatchObject({ deliveryStatus: "suppressed", reason: "already_shown" });
			expect(await outboundFor(database, "recovered-final")).toBe(0);
		} finally {
			await lifecycle.stop();
		}
	});

	test("a live answer is judged against the durable narration of its own run after memory is lost", async () => {
		const { database, lifecycle } = await createHarness();
		try {
			const runs = lifecycle.conversationRuns;
			const anchor = await runs.anchorForMessage({
				conversationId: "session-1",
				createIfMissing: true,
			});
			if (anchor === undefined) throw new Error("expected a run anchor");
			await insertDelivered(database, {
				at: new Date().toISOString(),
				id: "run-narration",
				runId: anchor.runId,
				text: "pulling the batch now",
			});
			// No beginTurn and no in-memory narration: only the durable row knows what was shown.
			const outcome = await lifecycle.replyDispatcher.handleAnswerOnce(
				answer({ entryId: "live-final", text: "pulling the batch now" }),
			);
			expect(outcome).toMatchObject({ deliveryStatus: "suppressed", reason: "already_shown" });
			expect(await outboundFor(database, "live-final")).toBe(0);
		} finally {
			await lifecycle.stop();
		}
	});

	test("a durable narration from another run does not suppress an unrelated answer", async () => {
		const { database, lifecycle } = await createHarness();
		try {
			await insertDelivered(database, {
				at: new Date().toISOString(),
				id: "other-run-narration",
				runId: "some-other-run",
				text: "an older turn said this",
			});
			const outcome = await lifecycle.replyDispatcher.handleAnswerOnce(
				answer({ entryId: "fresh-final", text: "an older turn said this" }),
			);
			expect(outcome?.deliveryStatus).toBe("sent");
			expect(await outboundFor(database, "fresh-final")).toBe(1);
		} finally {
			await lifecycle.stop();
		}
	});

	test("a live answer and a recovery of the same entry deliver it exactly once", async () => {
		const { database, lifecycle } = await createHarness();
		try {
			const dispatcher = lifecycle.replyDispatcher;
			const since = Date.now() - 60_000;
			// Both calls start before either awaits: the recovery sweep reaches the committed
			// answer while the live turn is still delivering it.
			const [live, recovered] = await Promise.all([
				dispatcher.handleAnswerOnce(answer({ entryId: "race-final", text: "race body" })),
				dispatcher.handleAnswerOnce(
					answer({ entryId: "race-final", recovered: true, text: "race body" }),
					since,
				),
			]);
			expect(live?.deliveryStatus).toBe("sent");
			expect(recovered).toMatchObject({ deliveryStatus: "skipped", reason: "in_flight" });
			expect(await outboundFor(database, "race-final")).toBe(1);
		} finally {
			await lifecycle.stop();
		}
	});
});
