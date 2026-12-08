import { eq } from "drizzle-orm";
import { sessionBaselineSchema, type SessionBaseline } from "@tsukaima/contracts";
import type { SeedConversationBaselineResult } from "@tsukaima/core";
import { conversations, type TsukaimaDatabase } from "@tsukaima/db";
import type { Logger } from "../logging.ts";

/**
 * Tracks the cross-day handoff baseline of each session.
 *
 * The summary text itself is durable in the conversation host's `pi.reset` handoff entry; this
 * store only keeps the metadata a client needs to explain it — whether a compaction is still
 * running, how the summary was produced, and which session it came from. The in-flight
 * `compacting` state is process-local because it cannot survive a restart: a rollover that was
 * interrupted never wrote a summary, and the settled `ready`/`none` record is what a client
 * reads after a restart.
 */
export class SessionBaselineStore {
	readonly #database: () => TsukaimaDatabase | undefined;
	readonly #logger: Logger;
	readonly #active = new Map<string, SessionBaseline>();

	constructor(database: () => TsukaimaDatabase | undefined, logger: Logger) {
		this.#database = database;
		this.#logger = logger.child("tsukaima::server::session-baseline");
	}

	/** Mark a session as compacting its predecessor's context, before the summarizer runs. */
	start(input: {
		readonly sessionId: string;
		readonly sourceSessionId: string | null;
		readonly sourceSessionTitle: string | null;
	}): SessionBaseline {
		const baseline: SessionBaseline = {
			error: null,
			method: "none",
			sourceSessionId: input.sourceSessionId,
			sourceSessionTitle: input.sourceSessionTitle,
			status: input.sourceSessionId === null ? "none" : "compacting",
			summaryChars: 0,
			summaryText: null,
			updatedAt: new Date().toISOString(),
		};
		this.#active.set(input.sessionId, baseline);
		return baseline;
	}

	/** Settle a session's baseline once {@link SeedConversationBaselineResult} is known. */
	async settle(input: {
		readonly result: SeedConversationBaselineResult;
		readonly sessionId: string;
		readonly sourceSessionId: string | null;
		readonly sourceSessionTitle: string | null;
		readonly summaryText?: string | null;
	}): Promise<SessionBaseline> {
		const summaryText = input.summaryText ?? null;
		const baseline: SessionBaseline = {
			error: null,
			method: input.result.method,
			sourceSessionId: input.sourceSessionId,
			sourceSessionTitle: input.sourceSessionTitle,
			status: input.result.seeded ? "ready" : "none",
			summaryChars: input.result.summaryChars,
			summaryText,
			updatedAt: new Date().toISOString(),
		};
		this.#active.delete(input.sessionId);
		await this.#persist(input.sessionId, baseline);
		return baseline;
	}

	/** Settle a session's baseline as failed; the session still starts, just without a summary. */
	async fail(input: {
		readonly error: string;
		readonly sessionId: string;
		readonly sourceSessionId: string | null;
		readonly sourceSessionTitle: string | null;
	}): Promise<SessionBaseline> {
		const baseline: SessionBaseline = {
			error: input.error,
			method: "none",
			sourceSessionId: input.sourceSessionId,
			sourceSessionTitle: input.sourceSessionTitle,
			status: "failed",
			summaryChars: 0,
			summaryText: null,
			updatedAt: new Date().toISOString(),
		};
		this.#active.delete(input.sessionId);
		await this.#persist(input.sessionId, baseline);
		return baseline;
	}

	/**
	 * The session's baseline, in-flight state first. `summaryText` is not stored here: a caller
	 * that needs the summary reads it from the conversation host, which owns the durable text.
	 */
	async read(sessionId: string): Promise<SessionBaseline | null> {
		const active = this.#active.get(sessionId);
		if (active !== undefined) return active;
		const database = this.#database();
		if (database === undefined) return null;
		const [row] = await database
			.select({ baselineJson: conversations.baselineJson })
			.from(conversations)
			.where(eq(conversations.id, sessionId))
			.limit(1);
		if (row === undefined) return null;
		return parseBaseline(row.baselineJson, this.#logger, sessionId);
	}

	/** Drop any in-flight state for a session that is being removed. */
	clear(sessionId: string): void {
		this.#active.delete(sessionId);
	}

	async #persist(sessionId: string, baseline: SessionBaseline): Promise<void> {
		const database = this.#database();
		if (database === undefined) return;
		try {
			await database
				.update(conversations)
				.set({ baselineJson: JSON.stringify(baseline) })
				.where(eq(conversations.id, sessionId));
		} catch (error) {
			this.#logger.warn("failed to persist session baseline", {
				error: error instanceof Error ? error.message : String(error),
				sessionId,
			});
		}
	}
}

function parseBaseline(
	raw: string | null,
	logger: Logger,
	sessionId: string,
): SessionBaseline | null {
	if (raw === null || raw.length === 0) return null;
	try {
		const parsed = sessionBaselineSchema.safeParse(JSON.parse(raw));
		if (parsed.success) return parsed.data;
	} catch {
		// A malformed row is reported below and treated as "no baseline".
	}
	logger.warn("ignored malformed session baseline row", { sessionId });
	return null;
}
