import { randomUUID } from "node:crypto";
import { and, asc, desc, eq, inArray, or, sql } from "drizzle-orm";
import type { LiveRunSnapshot } from "@tsukaima/core";
import type { RunRound, RunSegmentStatus, RunSegmentSummary } from "@tsukaima/contracts";
import {
	conversationRunSegments,
	conversationRuns,
	conversations,
	messages,
	type TsukaimaDatabase,
} from "@tsukaima/db";
import {
	durationMs,
	roundsToRunSteps,
	SegmentRoundAccumulator,
	type SegmentRow,
	toSegmentHeaderSummary,
	toSegmentSummary,
} from "./conversation-runs-helpers.ts";
import {
	anchorMatchesRunKey,
	closeOtherRunningSegmentsForRun,
	closeStaleRunningForConversation,
	reconcileOrphanedRunningRunsInDb,
	recordCommittedSegmentRounds,
	toAnchor,
	type CloseSegmentForOutboundInput,
	type CloseSegmentForSteerInput,
	type CommittedSegmentExclusion,
	type ConversationRunAnchor,
	type ConversationRunServiceOptions,
	type OpenSegmentInput,
	type RunRow,
	type SettleConversationRunInput,
	type SplitSegmentForSteerInput,
	type StartConversationRunInput,
	type StartedConversationRun,
} from "./conversation-runs-reconcile.ts";

export { roundsToRunSteps };
export type {
	CloseSegmentForOutboundInput,
	CloseSegmentForSteerInput,
	ConversationRunAnchor,
	ConversationRunServiceOptions,
	OpenSegmentInput,
	SettleConversationRunInput,
	SplitSegmentForSteerInput,
	StartConversationRunInput,
	StartedConversationRun,
};

/**
 * The durable run/segment timeline for one conversation.
 *
 * A message and the segment it anchors share one monotonic `seq` space, so a steer user message
 * can sit strictly between the segment it froze and the continuation segment. Every production
 * message insert asks this service for its `seq`; nothing infers order from wall clocks.
 */
export class ConversationRunService {
	readonly #database: () => TsukaimaDatabase | undefined;
	readonly #now: () => number;
	readonly #trackers = new Map<string, SegmentRoundAccumulator>();
	readonly #anchors = new Map<string, ConversationRunAnchor>();
	readonly #chains = new Map<string, Promise<void>>();
	readonly #finishedRunIds = new Map<string, string[]>();
	readonly #committedByRun = new Map<string, CommittedSegmentExclusion>();

	constructor(options: ConversationRunServiceOptions) {
		this.#database = options.database;
		this.#now = options.now ?? Date.now;
	}

	currentRounds(conversationId: string): RunRound[] {
		return this.#trackers.get(conversationId)?.rounds() ?? [];
	}

	segmentAnchor(conversationId: string): ConversationRunAnchor | undefined {
		return this.#anchors.get(conversationId);
	}

	clearSessionTracking(conversationId: string): void {
		const anchor = this.#anchors.get(conversationId);
		if (anchor !== undefined) this.#committedByRun.delete(anchor.runId);
		this.#trackers.delete(conversationId);
		this.#anchors.delete(conversationId);
		this.#chains.delete(conversationId);
		this.#finishedRunIds.delete(conversationId);
	}

	async reconcileOrphanedRunningRuns(
		activeConversationIds: ReadonlySet<string> = new Set(),
	): Promise<number> {
		return reconcileOrphanedRunningRunsInDb(this.#db(), activeConversationIds, this.#iso());
	}

	#recordCommittedRounds(runId: string, rounds: readonly RunRound[] | undefined): void {
		if (rounds === undefined || rounds.length === 0) return;
		let exclusion = this.#committedByRun.get(runId);
		if (exclusion === undefined) {
			exclusion = { callIds: new Set(), zeroToolSignatures: [] };
			this.#committedByRun.set(runId, exclusion);
		}
		recordCommittedSegmentRounds(exclusion, rounds);
	}

	/**
	 * Persist live run round metadata directly into `conversation_run_segments.rounds_json`.
	 * Serialized per conversation so rapid deltas never reorder or race with segment splits.
	 */
	observeRunSnapshot(conversationId: string, snapshot: LiveRunSnapshot): Promise<void> {
		const previous = this.#chains.get(conversationId) ?? Promise.resolve();
		const task = previous
			.catch(() => undefined)
			.then(() => this.#recordSnapshot(conversationId, snapshot));
		this.#chains.set(conversationId, task);
		void task.finally(() => {
			if (this.#chains.get(conversationId) === task) this.#chains.delete(conversationId);
		});
		return task;
	}

	async #drainObservations(conversationId: string): Promise<void> {
		for (;;) {
			const chain = this.#chains.get(conversationId);
			if (chain === undefined) return;
			await chain.catch(() => undefined);
			if (this.#chains.get(conversationId) === chain) this.#chains.delete(conversationId);
		}
	}

	#markFinished(conversationId: string, runId: string): void {
		const finished = this.#finishedRunIds.get(conversationId) ?? [];
		if (!finished.includes(runId)) finished.push(runId);
		this.#finishedRunIds.set(conversationId, finished.slice(-8));
	}

	async #recordSnapshot(conversationId: string, snapshot: LiveRunSnapshot): Promise<void> {
		const previousAnchor = this.#anchors.get(conversationId);
		if (
			snapshot.runId !== undefined &&
			this.#finishedRunIds.get(conversationId)?.includes(snapshot.runId) === true &&
			(previousAnchor === undefined || !anchorMatchesRunKey(previousAnchor, snapshot.runId))
		) {
			return;
		}
		let anchor = previousAnchor;
		if (anchor !== undefined && anchorMatchesRunKey(anchor, snapshot.runId)) {
			// Continue the current segment anchor.
		} else if (snapshot.runId !== undefined) {
			if (previousAnchor !== undefined && !anchorMatchesRunKey(previousAnchor, snapshot.runId)) {
				this.#markFinished(conversationId, previousAnchor.runId);
				if (previousAnchor.durableRunKey != null) {
					this.#markFinished(conversationId, previousAnchor.durableRunKey);
				}
			}
			const ensured = await this.#ensureLiveRunInternal({
				conversationId,
				durableRunKey: snapshot.runId,
			}).catch(() => undefined);
			if (ensured !== undefined) {
				anchor = ensured;
				this.#anchors.set(conversationId, ensured);
			}
		}
		let tracker = this.#trackers.get(conversationId);
		const trackerMismatch =
			tracker === undefined ||
			(anchor !== undefined &&
				tracker.segmentId !== undefined &&
				tracker.segmentId !== anchor.segmentId) ||
			(snapshot.runId !== undefined &&
				tracker.durableRunKey !== undefined &&
				tracker.durableRunKey !== snapshot.runId &&
				tracker.runId !== snapshot.runId);
		if (tracker === undefined || trackerMismatch) {
			tracker = new SegmentRoundAccumulator(anchor?.runId ?? snapshot.runId, anchor?.segmentId, {
				durableRunKey: snapshot.runId ?? anchor?.durableRunKey,
				excluded: anchor === undefined ? undefined : this.#committedByRun.get(anchor.runId),
			});
			this.#trackers.set(conversationId, tracker);
		} else {
			tracker.runId ??= anchor?.runId ?? snapshot.runId;
			tracker.segmentId ??= anchor?.segmentId;
			tracker.durableRunKey ??= snapshot.runId ?? anchor?.durableRunKey ?? undefined;
		}
		const rounds = tracker.observe(snapshot, this.#now());
		const signature = JSON.stringify(rounds);
		if (anchor !== undefined && rounds.length > 0 && tracker.lastSignature !== signature) {
			tracker.lastSignature = signature;
			await this.syncSegmentRounds(anchor.segmentId, rounds).catch(() => {
				tracker.lastSignature = "";
			});
		}
		if (snapshot.settled) {
			if (anchor !== undefined) this.#markFinished(conversationId, anchor.runId);
			if (snapshot.runId !== undefined) this.#markFinished(conversationId, snapshot.runId);
			if (anchor !== undefined && snapshot.failure !== undefined) {
				const failureStatus = /abort|interrupt|cancel/iu.test(snapshot.failure)
					? "interrupted"
					: "failed";
				await this.#settleRunInternal({
					conversationId,
					failureDetail: snapshot.failure,
					rounds,
					runId: anchor.runId,
					segmentId: anchor.segmentId,
					status: failureStatus,
				}).catch(() => undefined);
			}
		}
	}

	#db(): TsukaimaDatabase {
		const database = this.#database();
		if (database === undefined) throw new Error("Domain database is not ready");
		return database;
	}

	#iso(): string {
		return new Date(this.#now()).toISOString();
	}

	/**
	 * Atomically reserve the next timeline position of a conversation.
	 *
	 * SQLite evaluates the increment and the returned old value in one statement, so concurrent
	 * inserts can never share a `seq` or observe one out of order.
	 */
	async allocateSeq(conversationId: string): Promise<number> {
		const [row] = await this.#db()
			.update(conversations)
			.set({ nextSeq: sql`${conversations.nextSeq} + 1` })
			.where(eq(conversations.id, conversationId))
			.returning({ seq: conversations.nextSeq });
		if (row === undefined) throw new Error("Session not found");
		return row.seq - 1;
	}

	async startRun(input: StartConversationRunInput): Promise<StartedConversationRun> {
		const database = this.#db();
		const startedAt = this.#iso();
		await closeStaleRunningForConversation(database, input.conversationId, startedAt);
		const seq = await this.allocateSeq(input.conversationId);
		const runId = input.runId ?? randomUUID();
		const triggerKind = input.triggerKind ?? "initial";
		const triggerMessageId =
			input.triggerMessageId ?? (await this.#latestInboundMessageId(input.conversationId));
		await database.insert(conversationRuns).values({
			conversationId: input.conversationId,
			durableRunKey: input.durableRunKey ?? null,
			id: runId,
			seq,
			startedAt,
			status: "running",
			triggerMessageId,
			updatedAt: startedAt,
		});
		const segmentId = randomUUID();
		await database.insert(conversationRunSegments).values({
			conversationId: input.conversationId,
			id: segmentId,
			roundsJson: "[]",
			runId,
			segmentIndex: 0,
			seq,
			startedAt,
			status: "running",
			triggerKind,
			triggerMessageId,
			updatedAt: startedAt,
		});
		const [run] = await database
			.select()
			.from(conversationRuns)
			.where(eq(conversationRuns.id, runId))
			.limit(1);
		const [segment] = await database
			.select()
			.from(conversationRunSegments)
			.where(eq(conversationRunSegments.id, segmentId))
			.limit(1);
		if (run === undefined || segment === undefined) throw new Error("Failed to start run");
		const anchor = toAnchor(segment, run.durableRunKey);
		this.#anchors.set(input.conversationId, anchor);
		this.#trackers.set(
			input.conversationId,
			new SegmentRoundAccumulator(anchor.runId, anchor.segmentId, {
				durableRunKey: run.durableRunKey,
			}),
		);
		return { anchor, run, segment };
	}

	async #latestInboundMessage(
		conversationId: string,
	): Promise<
		{ readonly deliveryMode: string | null; readonly id: string; readonly seq: number } | undefined
	> {
		const [row] = await this.#db()
			.select({ deliveryMode: messages.deliveryMode, id: messages.id, seq: messages.seq })
			.from(messages)
			.where(and(eq(messages.conversationId, conversationId), eq(messages.direction, "inbound")))
			.orderBy(desc(messages.seq), desc(messages.occurredAt), desc(messages.id))
			.limit(1);
		return row;
	}

	async #latestInboundMessageId(conversationId: string): Promise<string | null> {
		return (await this.#latestInboundMessage(conversationId))?.id ?? null;
	}

	async activeRun(conversationId: string): Promise<RunRow | undefined> {
		const [run] = await this.#db()
			.select()
			.from(conversationRuns)
			.where(
				and(
					eq(conversationRuns.conversationId, conversationId),
					eq(conversationRuns.status, "running"),
				),
			)
			.orderBy(desc(conversationRuns.seq))
			.limit(1);
		return run;
	}

	async getRun(runId: string): Promise<RunRow | undefined> {
		const [run] = await this.#db()
			.select()
			.from(conversationRuns)
			.where(eq(conversationRuns.id, runId))
			.limit(1);
		return run;
	}

	/** The running segment of the conversation's active run, if it has one. */
	async activeAnchor(conversationId: string): Promise<ConversationRunAnchor | undefined> {
		const run = await this.activeRun(conversationId);
		if (run === undefined) return undefined;
		const segment = await this.getLatestSegmentForRun(run.id, "running");
		return segment === undefined ? undefined : toAnchor(segment, run.durableRunKey);
	}

	async getLatestSegmentForRun(
		runId: string,
		status?: RunSegmentStatus,
	): Promise<SegmentRow | undefined> {
		const [segment] = await this.#db()
			.select()
			.from(conversationRunSegments)
			.where(
				and(
					eq(conversationRunSegments.runId, runId),
					...(status === undefined ? [] : [eq(conversationRunSegments.status, status)]),
				),
			)
			.orderBy(desc(conversationRunSegments.segmentIndex))
			.limit(1);
		return segment;
	}

	async getSegmentById(segmentId: string): Promise<RunSegmentSummary | undefined> {
		const [segment] = await this.#db()
			.select()
			.from(conversationRunSegments)
			.where(eq(conversationRunSegments.id, segmentId))
			.limit(1);
		return segment === undefined ? undefined : toSegmentSummary(segment);
	}

	/** Newest segment of a run, as the public segment summary the transcript consumes. */
	async getLatestSegmentSummaryForRun(runId: string): Promise<RunSegmentSummary | undefined> {
		const segment = await this.getLatestSegmentForRun(runId);
		return segment === undefined ? undefined : toSegmentSummary(segment);
	}

	/**
	 * Resolve a run segment for a message, either through the row it belongs to or through the
	 * segment's final answer. `entryId` is `messages.durableEntryId` or the domain message id.
	 */
	async getSegmentForEntry(
		conversationId: string,
		entryId: string,
	): Promise<RunSegmentSummary | undefined> {
		const database = this.#db();
		const [row] = await database
			.select({
				id: messages.id,
				runId: messages.runId,
				segmentIndex: messages.segmentIndex,
			})
			.from(messages)
			.where(
				and(
					eq(messages.conversationId, conversationId),
					or(eq(messages.durableEntryId, entryId), eq(messages.id, entryId)),
				),
			)
			.orderBy(desc(messages.occurredAt), desc(messages.id))
			.limit(1);
		if (row === undefined) return undefined;
		if (row.runId !== null && row.segmentIndex !== null) {
			const [segment] = await database
				.select()
				.from(conversationRunSegments)
				.where(
					and(
						eq(conversationRunSegments.runId, row.runId),
						eq(conversationRunSegments.segmentIndex, row.segmentIndex),
					),
				)
				.limit(1);
			if (segment !== undefined) return toSegmentSummary(segment);
		}
		const [finalSegment] = await database
			.select()
			.from(conversationRunSegments)
			.where(
				and(
					eq(conversationRunSegments.conversationId, conversationId),
					eq(conversationRunSegments.finalMessageId, row.id),
				),
			)
			.limit(1);
		return finalSegment === undefined ? undefined : toSegmentSummary(finalSegment);
	}

	#segmentRangeFilters(
		conversationId: string,
		range: {
			readonly finalMessageIds?: readonly string[] | undefined;
			readonly includeRunning?: boolean | undefined;
			readonly maxSeq?: number | undefined;
			readonly minSeq?: number | undefined;
		},
	) {
		const filters = [eq(conversationRunSegments.conversationId, conversationId)];
		const seqFilters = [];
		if (range.minSeq !== undefined)
			seqFilters.push(sql`${conversationRunSegments.seq} >= ${range.minSeq}`);
		if (range.maxSeq !== undefined)
			seqFilters.push(sql`${conversationRunSegments.seq} <= ${range.maxSeq}`);
		const finalMessageIds = range.finalMessageIds?.filter((id) => id.length > 0) ?? [];
		const messageFilter =
			finalMessageIds.length === 0
				? undefined
				: inArray(conversationRunSegments.finalMessageId, finalMessageIds);
		const activeAnchor = this.#anchors.get(conversationId);
		const runningFilter =
			range.includeRunning === true
				? activeAnchor?.status === "running"
					? eq(conversationRunSegments.id, activeAnchor.segmentId)
					: sql`${conversationRunSegments.id} = (SELECT id FROM conversation_run_segments WHERE conversation_id = ${conversationId} AND status = 'running' ORDER BY seq DESC, segment_index DESC LIMIT 1)`
				: undefined;
		const branches = [];
		if (seqFilters.length > 0) {
			branches.push(seqFilters.length === 1 ? seqFilters[0]! : and(...seqFilters)!);
		}
		if (messageFilter !== undefined) branches.push(messageFilter);
		if (runningFilter !== undefined && branches.length > 0) branches.push(runningFilter);
		if (branches.length === 1) filters.push(branches[0]!);
		else if (branches.length > 1) filters.push(or(...branches)!);
		return filters;
	}

	async listSegmentsForConversation(
		conversationId: string,
		range: {
			readonly finalMessageIds?: readonly string[] | undefined;
			readonly includeRunning?: boolean | undefined;
			readonly maxSeq?: number | undefined;
			readonly minSeq?: number | undefined;
		} = {},
	): Promise<RunSegmentSummary[]> {
		const rows = await this.#db()
			.select()
			.from(conversationRunSegments)
			.where(and(...this.#segmentRangeFilters(conversationId, range)))
			.orderBy(asc(conversationRunSegments.seq), asc(conversationRunSegments.segmentIndex));
		return rows.map(toSegmentSummary);
	}

	async listSegmentHeadersForConversation(
		conversationId: string,
		range: {
			readonly finalMessageIds?: readonly string[] | undefined;
			readonly includeRunning?: boolean | undefined;
			readonly maxSeq?: number | undefined;
			readonly minSeq?: number | undefined;
		} = {},
	): Promise<RunSegmentSummary[]> {
		const rows = await this.#db()
			.select({
				durationMs: conversationRunSegments.durationMs,
				endedAt: conversationRunSegments.endedAt,
				failureDetail: conversationRunSegments.failureDetail,
				finalMessageId: conversationRunSegments.finalMessageId,
				id: conversationRunSegments.id,
				roundsJson: conversationRunSegments.roundsJson,
				runId: conversationRunSegments.runId,
				segmentIndex: conversationRunSegments.segmentIndex,
				seq: conversationRunSegments.seq,
				startedAt: conversationRunSegments.startedAt,
				status: conversationRunSegments.status,
				triggerKind: conversationRunSegments.triggerKind,
				triggerMessageId: conversationRunSegments.triggerMessageId,
			})
			.from(conversationRunSegments)
			.where(and(...this.#segmentRangeFilters(conversationId, range)))
			.orderBy(asc(conversationRunSegments.seq), asc(conversationRunSegments.segmentIndex));
		return rows.map(toSegmentHeaderSummary);
	}

	/**
	 * Freeze the running segment before a steer message is inserted. Its rounds are stored here,
	 * so work from before the steer can never leak into the continuation segment.
	 */
	async closeActiveSegmentForSteer(
		input: CloseSegmentForSteerInput,
	): Promise<SegmentRow | undefined> {
		const database = this.#db();
		await this.#drainObservations(input.conversationId);
		const run =
			input.runId === undefined
				? await this.activeRun(input.conversationId)
				: await this.getRun(input.runId);
		if (run === undefined || run.status !== "running") return undefined;
		const segment = await this.getLatestSegmentForRun(run.id, "running");
		if (segment === undefined) return undefined;
		const endedAt = this.#iso();
		const fallbackRounds = this.currentRounds(input.conversationId);
		const candidateRounds = input.currentRounds ?? fallbackRounds;
		const nextRounds = candidateRounds.length === 0 ? undefined : candidateRounds;
		await database
			.update(conversationRunSegments)
			.set({
				durationMs: durationMs(segment.startedAt, endedAt),
				endedAt,
				...(nextRounds === undefined ? {} : { roundsJson: JSON.stringify(nextRounds) }),
				status: "steered",
				updatedAt: endedAt,
			})
			.where(eq(conversationRunSegments.id, segment.id));
		this.#recordCommittedRounds(run.id, nextRounds);
		const [updated] = await database
			.select()
			.from(conversationRunSegments)
			.where(eq(conversationRunSegments.id, segment.id))
			.limit(1);
		return updated;
	}

	/**
	 * Open the continuation segment of a steered run at its own timeline position.
	 */
	async openSegment(input: OpenSegmentInput): Promise<ConversationRunAnchor> {
		const database = this.#db();
		const latest = await this.getLatestSegmentForRun(input.runId);
		if (latest === undefined) throw new Error("Run not found");
		const now = this.#iso();
		const seq = input.seq ?? (await this.allocateSeq(input.conversationId));
		const segmentId = randomUUID();
		await database.insert(conversationRunSegments).values({
			conversationId: input.conversationId,
			id: segmentId,
			roundsJson: "[]",
			runId: input.runId,
			segmentIndex: latest.segmentIndex + 1,
			seq,
			startedAt: now,
			status: "running",
			triggerKind: input.triggerKind,
			triggerMessageId: input.triggerMessageId ?? null,
			updatedAt: now,
		});
		await database
			.update(conversationRuns)
			.set({ updatedAt: now })
			.where(eq(conversationRuns.id, input.runId));
		const [segment] = await database
			.select()
			.from(conversationRunSegments)
			.where(eq(conversationRunSegments.id, segmentId))
			.limit(1);
		if (segment === undefined) throw new Error("Failed to open run segment");
		const run = await this.getRun(input.runId);
		const anchor = toAnchor(segment, run?.durableRunKey);
		this.#anchors.set(input.conversationId, anchor);
		this.#trackers.set(
			input.conversationId,
			new SegmentRoundAccumulator(anchor.runId, anchor.segmentId, {
				durableRunKey: run?.durableRunKey,
				excluded: this.#committedByRun.get(anchor.runId),
			}),
		);
		return anchor;
	}

	/**
	 * Close the running segment at a mid-turn outbound message and open its continuation.
	 *
	 * The message row anchors the closed segment, so the transcript renders the work that led
	 * to it. The continuation starts after that message and owns everything that follows.
	 */
	async splitSegmentForOutbound(input: CloseSegmentForOutboundInput): Promise<
		| {
				readonly closedSegment: RunSegmentSummary;
				readonly segment: ConversationRunAnchor;
		  }
		| undefined
	> {
		const database = this.#db();
		await this.#drainObservations(input.conversationId);
		const run = await this.activeRun(input.conversationId);
		if (run === undefined) return undefined;
		const segment = await this.getLatestSegmentForRun(run.id, "running");
		if (segment === undefined) return undefined;
		const candidateRounds = input.currentRounds ?? this.currentRounds(input.conversationId);
		const currentRounds = candidateRounds.length === 0 ? undefined : candidateRounds;
		const endedAt = this.#iso();
		await database
			.update(conversationRunSegments)
			.set({
				durationMs: durationMs(segment.startedAt, endedAt),
				endedAt,
				finalMessageId: input.finalMessageId,
				...(currentRounds === undefined ? {} : { roundsJson: JSON.stringify(currentRounds) }),
				status: "completed",
				updatedAt: endedAt,
			})
			.where(eq(conversationRunSegments.id, segment.id));
		this.#recordCommittedRounds(run.id, currentRounds);
		const [closed] = await database
			.select()
			.from(conversationRunSegments)
			.where(eq(conversationRunSegments.id, segment.id))
			.limit(1);
		if (closed === undefined) return undefined;
		const next = await this.openSegment({
			conversationId: input.conversationId,
			runId: run.id,
			triggerKind: "initial",
		});
		return { closedSegment: toSegmentSummary(closed), segment: next };
	}

	/**
	 * Close the active segment and place a steer message strictly between it and its successor.
	 */
	async splitSegmentForSteer(input: SplitSegmentForSteerInput): Promise<
		| {
				readonly closedSegment: SegmentRow;
				readonly runId: string;
				readonly segment: ConversationRunAnchor;
				readonly triggerMessageId: string;
				readonly triggerSeq: number;
		  }
		| undefined
	> {
		const closed = await this.closeActiveSegmentForSteer({
			conversationId: input.conversationId,
			...(input.currentRounds === undefined ? {} : { currentRounds: input.currentRounds }),
			...(input.runId === undefined ? {} : { runId: input.runId }),
		});
		if (closed === undefined) return undefined;
		const triggerSeq = await this.allocateSeq(input.conversationId);
		const triggerMessageId = await input.persistTrigger({
			runId: closed.runId,
			segmentIndex: closed.segmentIndex + 1,
			seq: triggerSeq,
		});
		const segment = await this.openSegment({
			conversationId: input.conversationId,
			runId: closed.runId,
			triggerKind: "steer",
			triggerMessageId,
		});
		return {
			closedSegment: closed,
			runId: closed.runId,
			segment,
			triggerMessageId,
			triggerSeq,
		};
	}

	async syncSegmentRounds(segmentId: string, rounds: readonly RunRound[]): Promise<void> {
		await this.#db()
			.update(conversationRunSegments)
			.set({ roundsJson: JSON.stringify(rounds), updatedAt: this.#iso() })
			.where(eq(conversationRunSegments.id, segmentId));
	}

	/**
	 * Freeze the active run before an interrupting user message is persisted.
	 *
	 * The run and its segment keep the `seq` they already had; the interruption message is
	 * allocated afterwards, so the transcript can never show it before the work it interrupted.
	 */
	async interruptActiveRun(
		conversationId: string,
		currentRounds?: readonly RunRound[],
	): Promise<RunSegmentSummary | undefined> {
		await this.#drainObservations(conversationId);
		return await this.#interruptActiveRunInternal(conversationId, currentRounds);
	}

	async #interruptActiveRunInternal(
		conversationId: string,
		currentRounds?: readonly RunRound[],
	): Promise<RunSegmentSummary | undefined> {
		const database = this.#db();
		const run = await this.activeRun(conversationId);
		if (run === undefined) return undefined;
		const segment =
			(await this.getLatestSegmentForRun(run.id, "running")) ??
			(await this.getLatestSegmentForRun(run.id));
		if (segment === undefined) return undefined;
		const endedAt = this.#iso();
		const candidateRounds = currentRounds ?? this.currentRounds(conversationId);
		const nextRounds = candidateRounds.length === 0 ? undefined : candidateRounds;
		const roundsJson = nextRounds === undefined ? segment.roundsJson : JSON.stringify(nextRounds);
		await database
			.update(conversationRunSegments)
			.set({
				durationMs: durationMs(segment.startedAt, endedAt),
				endedAt,
				roundsJson,
				status: "interrupted",
				updatedAt: endedAt,
			})
			.where(eq(conversationRunSegments.id, segment.id));
		await closeOtherRunningSegmentsForRun(database, run.id, segment.id, endedAt);
		await database
			.update(conversationRuns)
			.set({
				durationMs: durationMs(run.startedAt, endedAt),
				endedAt,
				status: "interrupted",
				updatedAt: endedAt,
			})
			.where(eq(conversationRuns.id, run.id));
		const [updated] = await database
			.select()
			.from(conversationRunSegments)
			.where(eq(conversationRunSegments.id, segment.id))
			.limit(1);
		this.#markFinished(conversationId, run.id);
		if (run.durableRunKey !== null) this.#markFinished(conversationId, run.durableRunKey);
		this.#committedByRun.delete(run.id);
		this.#trackers.delete(conversationId);
		this.#anchors.delete(conversationId);
		return updated === undefined ? undefined : toSegmentSummary(updated);
	}

	/**
	 * Settle a segment and its run once the answer (or its suppression) is durable.
	 */
	async settleRun(input: SettleConversationRunInput): Promise<RunSegmentSummary | undefined> {
		await this.#drainObservations(input.conversationId);
		return await this.#settleRunInternal(input);
	}

	async #settleRunInternal(
		input: SettleConversationRunInput,
	): Promise<RunSegmentSummary | undefined> {
		const database = this.#db();
		const latest =
			input.runId === undefined ? await this.getLatestRun(input.conversationId) : undefined;
		const run = input.runId === undefined ? latest : await this.getRun(input.runId);
		if (run === undefined) return undefined;
		let segment =
			input.segmentId === undefined
				? undefined
				: (
						await database
							.select()
							.from(conversationRunSegments)
							.where(eq(conversationRunSegments.id, input.segmentId))
							.limit(1)
					)[0];
		if (segment === undefined && input.finalMessageId !== undefined) {
			segment = await this.getLatestSegmentForRun(run.id, "running");
		}
		if (segment === undefined && (await this.activeRun(input.conversationId)) !== undefined) {
			segment = await this.getLatestSegmentForRun(run.id, "running");
		}
		if (segment === undefined) return undefined;
		const trackedRounds = this.currentRounds(input.conversationId);
		const resolvedRounds = input.rounds ?? (trackedRounds.length > 0 ? trackedRounds : undefined);
		const endedAt = this.#iso();
		await database
			.update(conversationRunSegments)
			.set({
				durationMs: durationMs(segment.startedAt, endedAt),
				endedAt,
				...(input.failureDetail === undefined ? {} : { failureDetail: input.failureDetail }),
				...(input.finalMessageId === undefined ? {} : { finalMessageId: input.finalMessageId }),
				...(resolvedRounds === undefined ? {} : { roundsJson: JSON.stringify(resolvedRounds) }),
				status: input.status,
				updatedAt: endedAt,
			})
			.where(eq(conversationRunSegments.id, segment.id));
		await closeOtherRunningSegmentsForRun(database, run.id, segment.id, endedAt);
		await database
			.update(conversationRuns)
			.set({
				durationMs: durationMs(run.startedAt, endedAt),
				endedAt,
				...(input.failureDetail === undefined ? {} : { failureDetail: input.failureDetail }),
				status: input.status,
				updatedAt: endedAt,
			})
			.where(eq(conversationRuns.id, run.id));
		const [updated] = await database
			.select()
			.from(conversationRunSegments)
			.where(eq(conversationRunSegments.id, segment.id))
			.limit(1);
		this.#markFinished(input.conversationId, run.id);
		if (run.durableRunKey !== null) this.#markFinished(input.conversationId, run.durableRunKey);
		this.#committedByRun.delete(run.id);
		this.#trackers.delete(input.conversationId);
		this.#anchors.delete(input.conversationId);
		return updated === undefined ? undefined : toSegmentSummary(updated);
	}

	async getLatestRun(conversationId: string): Promise<RunRow | undefined> {
		const [run] = await this.#db()
			.select()
			.from(conversationRuns)
			.where(eq(conversationRuns.conversationId, conversationId))
			.orderBy(desc(conversationRuns.seq))
			.limit(1);
		return run;
	}

	/**
	 * Align live observation with a durable run. A live snapshot that names a different durable
	 * run key starts a new run; the same key continues its current segment.
	 */
	async ensureLiveRun(input: {
		readonly conversationId: string;
		readonly durableRunKey?: string | undefined;
		readonly triggerMessageId?: string | null | undefined;
	}): Promise<ConversationRunAnchor | undefined> {
		return await this.#ensureLiveRunInternal(input, true);
	}

	async #ensureLiveRunInternal(
		input: {
			readonly conversationId: string;
			readonly durableRunKey?: string | undefined;
			readonly triggerMessageId?: string | null | undefined;
		},
		drainObservations = false,
	): Promise<ConversationRunAnchor | undefined> {
		const active = await this.activeAnchor(input.conversationId);
		if (active !== undefined) {
			const run = await this.getRun(active.runId);
			if (run === undefined) return active;
			const latestInbound =
				run.durableRunKey === null
					? await this.#latestInboundMessage(input.conversationId)
					: undefined;
			const staleUnbound =
				latestInbound !== undefined &&
				latestInbound.seq > active.seq &&
				latestInbound.deliveryMode === null;
			if (
				staleUnbound ||
				(input.durableRunKey !== undefined &&
					run.durableRunKey !== null &&
					run.durableRunKey !== input.durableRunKey)
			) {
				if (drainObservations) await this.interruptActiveRun(input.conversationId);
				else await this.#interruptActiveRunInternal(input.conversationId);
				return (
					await this.startRun({
						conversationId: input.conversationId,
						...(input.durableRunKey === undefined ? {} : { durableRunKey: input.durableRunKey }),
						...(input.triggerMessageId === undefined
							? {}
							: { triggerMessageId: input.triggerMessageId }),
					})
				).anchor;
			}
			if (run.durableRunKey === null && input.durableRunKey !== undefined) {
				await this.#db()
					.update(conversationRuns)
					.set({ durableRunKey: input.durableRunKey, updatedAt: this.#iso() })
					.where(eq(conversationRuns.id, run.id));
				return { ...active, durableRunKey: input.durableRunKey };
			}
			return active;
		}
		const latest = await this.getLatestRun(input.conversationId);
		if (
			latest !== undefined &&
			input.durableRunKey !== undefined &&
			latest.durableRunKey === input.durableRunKey
		) {
			const segment = await this.getLatestSegmentForRun(latest.id);
			if (segment !== undefined) return toAnchor(segment);
		}
		return (
			await this.startRun({
				conversationId: input.conversationId,
				...(input.durableRunKey === undefined ? {} : { durableRunKey: input.durableRunKey }),
				...(input.triggerMessageId === undefined
					? {}
					: { triggerMessageId: input.triggerMessageId }),
			})
		).anchor;
	}

	/** Existing anchor for a message row, or a fresh run when the conversation has none. */
	async anchorForMessage(input: {
		readonly conversationId: string;
		readonly createIfMissing?: boolean;
		readonly durableRunKey?: string | undefined;
		readonly triggerMessageId?: string | null | undefined;
	}): Promise<ConversationRunAnchor | undefined> {
		const active = await this.activeAnchor(input.conversationId);
		if (active !== undefined || input.createIfMissing !== true) return active;
		const latest = await this.getLatestRun(input.conversationId);
		if (input.durableRunKey !== undefined) {
			if (latest !== undefined && latest.durableRunKey === input.durableRunKey) {
				const segment = await this.getLatestSegmentForRun(latest.id);
				if (segment !== undefined) return toAnchor(segment);
			}
		} else if (latest !== undefined) {
			// A second answer for an already-settled turn must not mint a new empty run. A real
			// follow-up owns an inbound row newer than the latest segment; live execution creates
			// its next run from its own snapshot before any answer can exist.
			const [segment, inbound] = await Promise.all([
				this.getLatestSegmentForRun(latest.id),
				this.#latestInboundMessage(input.conversationId),
			]);
			if (segment !== undefined && (inbound === undefined || inbound.seq <= segment.seq)) {
				return undefined;
			}
		}
		return (
			await this.startRun({
				conversationId: input.conversationId,
				...(input.durableRunKey === undefined ? {} : { durableRunKey: input.durableRunKey }),
				...(input.triggerMessageId === undefined
					? {}
					: { triggerMessageId: input.triggerMessageId }),
			})
		).anchor;
	}
}
