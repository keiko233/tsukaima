import type { MessagePage, MessageSummary, RunSegmentSummary } from "@tsukaima/contracts";

export interface SessionEpochToken {
	readonly epoch: number;
	readonly sessionId: string;
}

function compareMessages(left: MessageSummary, right: MessageSummary): number {
	if (left.seq !== right.seq) return left.seq - right.seq;
	const timeDiff = Date.parse(left.occurredAt) - Date.parse(right.occurredAt);
	if (Number.isFinite(timeDiff) && timeDiff !== 0) return timeDiff;
	return left.id.localeCompare(right.id);
}

function compareSegments(left: RunSegmentSummary, right: RunSegmentSummary): number {
	if (left.seq !== right.seq) return left.seq - right.seq;
	if (left.segmentIndex !== right.segmentIndex) return left.segmentIndex - right.segmentIndex;
	return left.id.localeCompare(right.id);
}

/**
 * Normalized, monotonic per-session transcript store keyed by `id`.
 *
 * Guarantees:
 * - `applyLatestPage` (refresh without cursor / SSE reconnect) monotonically upserts incoming
 *   messages and segments without deleting loaded history (`seq < incomingPage.minSeq`) and
 *   without clobbering `oldestLoadedCursor`.
 * - `(sessionId, epoch)` token rejects stale async responses after rapid session switches.
 * - `mergeSegment` preserves already-loaded `rounds` if an incoming header-only summary arrives
 *   for the same segment id.
 */
export class SessionTranscriptStore {
	#sessionId: string;
	#epoch = 0;
	readonly #messagesById = new Map<string, MessageSummary>();
	readonly #segmentsById = new Map<string, RunSegmentSummary>();
	#oldestLoadedCursor: string | null | undefined = undefined;
	#hydrated = false;

	constructor(sessionId: string) {
		this.#sessionId = sessionId;
	}

	get sessionId(): string {
		return this.#sessionId;
	}

	get epoch(): number {
		return this.#epoch;
	}

	get oldestLoadedCursor(): string | null | undefined {
		return this.#oldestLoadedCursor;
	}

	get messageCount(): number {
		return this.#messagesById.size;
	}

	get hasHydrated(): boolean {
		return this.#hydrated;
	}

	currentToken(): SessionEpochToken {
		return { epoch: this.#epoch, sessionId: this.#sessionId };
	}

	isCurrent(token: SessionEpochToken): boolean {
		return token.sessionId === this.#sessionId && token.epoch === this.#epoch;
	}

	reset(nextSessionId: string): SessionEpochToken {
		this.#sessionId = nextSessionId;
		this.#epoch += 1;
		this.#messagesById.clear();
		this.#segmentsById.clear();
		this.#oldestLoadedCursor = undefined;
		this.#hydrated = false;
		return this.currentToken();
	}

	applyOlderPage(token: SessionEpochToken, page: MessagePage): boolean {
		if (!this.isCurrent(token)) return false;
		this.#upsertPage(page);
		this.#oldestLoadedCursor = page.nextCursor;
		this.#hydrated = true;
		return true;
	}

	applyLatestPage(token: SessionEpochToken, page: MessagePage): boolean {
		if (!this.isCurrent(token)) return false;
		this.#upsertPage(page);
		// Only seed oldestLoadedCursor on the first load; never clobber an older cursor loaded
		// via pagination when a latest-page refresh or SSE reconnect arrives.
		if (this.#oldestLoadedCursor === undefined) {
			this.#oldestLoadedCursor = page.nextCursor;
		}
		this.#hydrated = true;
		return true;
	}

	orderedMessages(): MessageSummary[] {
		return [...this.#messagesById.values()].toSorted(compareMessages);
	}

	orderedSegments(): RunSegmentSummary[] {
		return [...this.#segmentsById.values()].toSorted(compareSegments);
	}

	hasMessage(messageId: string): boolean {
		return this.#messagesById.has(messageId);
	}

	#upsertPage(page: MessagePage): void {
		for (const message of page.messages) {
			this.#messagesById.set(message.id, message);
		}
		for (const segment of page.runSegments) {
			const existing = this.#segmentsById.get(segment.id);
			if (
				existing !== undefined &&
				existing.roundsLoaded === true &&
				existing.rounds.length > 0 &&
				segment.roundsLoaded === false
			) {
				this.#segmentsById.set(segment.id, {
					...segment,
					rounds: existing.rounds,
					roundsLoaded: true,
				});
			} else {
				this.#segmentsById.set(segment.id, segment);
			}
		}
	}
}
