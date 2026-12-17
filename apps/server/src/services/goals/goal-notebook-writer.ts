import type { GoalRecord, GoalStatus } from "@tsukaima/contracts";
import type { AuditEntry } from "@tsukaima/sdk";
import type { Logger } from "../../logging.ts";
import { notebookProjectOwnerId, resolveGoalNotebookKey } from "./goal-notebook-key.ts";

/** Statuses whose transitions always deserve a durable notebook record. */
export const GOAL_NOTEBOOK_LOG_STATUSES: ReadonlySet<GoalStatus> = new Set([
	"completed",
	"failed",
	"cancelled",
	"needs_attention",
]);

export function isGoalNotebookLogStatus(status: GoalStatus): boolean {
	return GOAL_NOTEBOOK_LOG_STATUSES.has(status);
}

const MAX_SECTION_BYTES = 2_000;

export interface GoalNotebookPatchInput {
	readonly actorId: string;
	readonly actorKind: "system";
	readonly content: string;
	readonly operation: "append";
	readonly path: string;
	readonly sessionId: string;
}

export interface GoalNotebookRevisionLookup {
	readonly actorId: string;
	readonly ownerId: string;
	readonly vfsPath: string;
}

/** Narrow port so the writer never depends on the lifecycle composition or the full MemoryService. */
export interface GoalNotebookWriterPort {
	readonly audit?: ((entry: AuditEntry) => Promise<void> | void) | undefined;
	readonly log: Logger;
	hasRevisionWithActor(input: GoalNotebookRevisionLookup): Promise<boolean>;
	patch(input: GoalNotebookPatchInput): Promise<unknown>;
}

function truncateUtf8(value: string, maxBytes: number): string {
	if (Buffer.byteLength(value, "utf8") <= maxBytes) return value;
	const ellipsis = "…";
	const ellipsisBytes = Buffer.byteLength(ellipsis, "utf8");
	let output = "";
	for (const character of value) {
		if (Buffer.byteLength(output + character, "utf8") > maxBytes - ellipsisBytes) break;
		output += character;
	}
	return `${output}${ellipsis}`;
}

function singleLine(value: string | null | undefined, maxBytes: number): string | undefined {
	if (value === null || value === undefined) return undefined;
	const normalized = value.replace(/\s+/gu, " ").trim();
	if (normalized.length === 0) return undefined;
	return truncateUtf8(normalized, maxBytes);
}

function formatUsage(goal: GoalRecord): string | undefined {
	const parts: string[] = [];
	if (typeof goal.usage.modelTurns === "number") parts.push(`model turns ${goal.usage.modelTurns}`);
	if (typeof goal.usage.actions === "number") parts.push(`actions ${goal.usage.actions}`);
	if (typeof goal.usage.toolCalls === "number") parts.push(`tool calls ${goal.usage.toolCalls}`);
	return parts.length === 0 ? undefined : parts.join(", ");
}

function buildFallbackSection(goal: GoalRecord): string {
	const parsedUpdatedAt = new Date(goal.updatedAt);
	const updatedAt = Number.isNaN(parsedUpdatedAt.getTime())
		? new Date().toISOString()
		: parsedUpdatedAt.toISOString();
	const lines = [`## ${goal.status} (v${goal.version}, ${updatedAt})`, ""];
	const title = singleLine(goal.title, 160);
	const objective = singleLine(goal.objective, 320);
	const summary = singleLine(goal.summary, 320);
	const failureReason = singleLine(goal.failureReason, 320);
	const stage = singleLine(goal.stage, 120);
	const usage = formatUsage(goal);
	if (title !== undefined) lines.push(`- Title: ${title}`);
	if (objective !== undefined) lines.push(`- Objective: ${objective}`);
	if (summary !== undefined) lines.push(`- Summary: ${summary}`);
	if (failureReason !== undefined) lines.push(`- Failure: ${failureReason}`);
	if (usage !== undefined) lines.push(`- Usage: ${usage}`);
	if (stage !== undefined) lines.push(`- Stage: ${stage}`);
	return truncateUtf8(`${lines.join("\n")}\n`, MAX_SECTION_BYTES);
}

export class GoalNotebookWriter {
	readonly #pending = new Map<string, Promise<void>>();
	readonly #port: GoalNotebookWriterPort;

	constructor(port: GoalNotebookWriterPort) {
		this.#port = port;
	}

	/**
	 * Best-effort durable record for a settled Goal. Never throws: a missing notebook, disabled
	 * memory, a denied write or any storage error is only logged so Goal transitions and startup
	 * recovery always continue.
	 */
	async maybeWriteFallbackLog(goal: GoalRecord): Promise<void> {
		try {
			if (!isGoalNotebookLogStatus(goal.status)) return;
			if (goal.ownerIsAdmin === false) return;
			const actorId = `goal-log:${goal.id}:${goal.status}:v${goal.version}`;
			const previous = this.#pending.get(actorId) ?? Promise.resolve();
			const next = previous.then(() => this.#writeFallback(goal, actorId));
			this.#pending.set(actorId, next);
			try {
				await next;
			} finally {
				if (this.#pending.get(actorId) === next) this.#pending.delete(actorId);
			}
		} catch (error) {
			this.#warn(goal, error);
		}
	}

	async #writeFallback(goal: GoalRecord, actorId: string): Promise<void> {
		try {
			const notebookKey = resolveGoalNotebookKey({
				adapterKind: goal.adapterKind,
				goalId: goal.id,
				notebookKey: goal.notebookKey,
				originChatKind: goal.originChatKind,
				ownerPlatformId: goal.ownerPlatformId,
				ownerUserId: goal.ownerUserId,
				parentChatObjectId: goal.parentChatObjectId,
				targetId: goal.targetId,
			});
			const ownerId = notebookProjectOwnerId(notebookKey);
			const vfsPath = `log/${goal.id}.md`;
			if (await this.#port.hasRevisionWithActor({ actorId, ownerId, vfsPath })) return;
			const path = `/projects/${ownerId}/${vfsPath}`;
			await this.#port.patch({
				actorId,
				actorKind: "system",
				content: buildFallbackSection(goal),
				operation: "append",
				path,
				sessionId: goal.sessionId,
			});
			await this.#port.audit?.({
				action: "goal.notebook.log",
				actorKind: "system",
				payload: { path, status: goal.status },
				result: "ok",
				targetId: goal.id,
				targetKind: "goal",
			});
		} catch (error) {
			this.#warn(goal, error);
		}
	}

	#warn(goal: GoalRecord, error: unknown): void {
		this.#port.log.warn("goal notebook fallback log failed", {
			error: error instanceof Error ? error.message : String(error),
			goalId: goal.id,
			status: goal.status,
		});
	}
}
