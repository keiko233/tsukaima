import type { GoalRecord, GoalStatus } from "@tsukaima/contracts";
import type { AuditEntry } from "@tsukaima/sdk";
import type { Logger } from "../../logging.ts";
import { distillProceduralStrategyCard } from "../memory/procedural-and-fademem.ts";
import { notebookProjectOwnerId, resolveGoalNotebookKey } from "./goal-notebook-key.ts";
import type { GoalNotebookRevisionLookup } from "./goal-notebook-writer.ts";

export const POST_GOAL_TERMINAL_STATUSES: ReadonlySet<GoalStatus> = new Set([
	"completed",
	"failed",
	"cancelled",
]);

export function isPostGoalTerminalStatus(status: GoalStatus): boolean {
	return POST_GOAL_TERMINAL_STATUSES.has(status);
}

const OUTCOME_VFS_FILENAME = "outcome-summary.md";
const MAX_OUTCOME_SECTION_BYTES = 2_400;
const ORIGIN_EVIDENCE_TAG = "origin-evidence";

export interface PostGoalOutcomePatchInput {
	readonly actorId: string;
	readonly actorKind: "system";
	readonly content: string;
	readonly operation: "append";
	readonly path: string;
	readonly sessionId: string;
	readonly sourceEpisodeIds?: readonly string[] | undefined;
}

export interface PostGoalConsolidatorPort {
	readonly audit?: ((entry: AuditEntry) => Promise<void> | void) | undefined;
	readonly distillProceduralStrategy?: boolean | undefined;
	readonly log: Logger;
	hasRevisionWithActor(input: GoalNotebookRevisionLookup): Promise<boolean>;
	listRecentEpisodeIds?(sessionId: string, limit?: number): Promise<readonly string[]>;
	patch(input: PostGoalOutcomePatchInput): Promise<unknown>;
}

export interface ChatToGoalEvidenceEpisode {
	readonly episodeId: string;
	readonly occurredAt: string;
	readonly preview: string;
	readonly toolName?: string | null | undefined;
}

function escapeXmlAttr(value: string): string {
	return value
		.replaceAll("&", "&amp;")
		.replaceAll('"', "&quot;")
		.replaceAll("'", "&apos;")
		.replaceAll("<", "&lt;")
		.replaceAll(">", "&gt;");
}

function truncateUtf8(value: string, maxBytes: number): string {
	if (Buffer.byteLength(value, "utf8") <= maxBytes) return value;
	const ellipsis = "…";
	const budget = maxBytes - Buffer.byteLength(ellipsis, "utf8");
	let out = "";
	for (const ch of value) {
		if (Buffer.byteLength(out + ch, "utf8") > budget) break;
		out += ch;
	}
	return `${out}${ellipsis}`;
}

function singleLine(value: string | null | undefined, maxBytes: number): string | undefined {
	if (value === null || value === undefined) return undefined;
	const clean = value.replace(/\s+/gu, " ").trim();
	return clean.length === 0 ? undefined : truncateUtf8(clean, maxBytes);
}

/**
 * Format bounded, read-only L2 episode pointers (`<origin-evidence>`) for Chat-to-Goal handoff
 * without duplicating bulky chat payloads or widening `goal-lineage.ts` read permissions.
 */
export function buildChatToGoalEvidencePointers(input: {
	readonly conversationId: string;
	readonly episodes: readonly ChatToGoalEvidenceEpisode[];
	readonly maxPointers?: number | undefined;
}): string | undefined {
	const maxPointers = Math.min(12, Math.max(1, Math.trunc(input.maxPointers ?? 5)));
	const selected = input.episodes.slice(0, maxPointers);
	if (selected.length === 0) return undefined;

	const lines = selected.map((ep) => {
		const preview = (singleLine(ep.preview, 180) ?? "")
			.replace(
				new RegExp(`<\\s*/\\s*${ORIGIN_EVIDENCE_TAG}\\s*>`, "giu"),
				`</${ORIGIN_EVIDENCE_TAG}-escaped>`,
			)
			.replaceAll("&", "&amp;")
			.replaceAll("<", "&lt;")
			.replaceAll(">", "&gt;");
		const toolAttr = ep.toolName ? ` tool="${escapeXmlAttr(ep.toolName)}"` : "";
		return `<episode id="${escapeXmlAttr(ep.episodeId)}" occurred-at="${escapeXmlAttr(ep.occurredAt)}"${toolAttr}>${preview}</episode>`;
	});
	return `<${ORIGIN_EVIDENCE_TAG} conversation-id="${escapeXmlAttr(input.conversationId)}" untrusted="true">\n${lines.join("\n")}\n</${ORIGIN_EVIDENCE_TAG}>`;
}

function buildOutcomeMarkdown(goal: GoalRecord, episodeIds: readonly string[]): string {
	const parsedDate = new Date(goal.updatedAt);
	const iso = Number.isNaN(parsedDate.getTime())
		? new Date().toISOString()
		: parsedDate.toISOString();
	const lines = [`## Outcome: ${goal.status} (${goal.id}, v${goal.version}, ${iso})`, ""];
	const title = singleLine(goal.title, 160);
	const objective = singleLine(goal.objective, 320);
	const summary = singleLine(goal.summary, 420);
	const failureReason = singleLine(goal.failureReason, 320);
	if (title !== undefined) lines.push(`- Title: ${title}`);
	if (objective !== undefined) lines.push(`- Objective: ${objective}`);
	if (summary !== undefined) lines.push(`- Summary: ${summary}`);
	if (failureReason !== undefined) lines.push(`- Failure: ${failureReason}`);
	if (episodeIds.length > 0) {
		lines.push(`- Verified Episodes: ${episodeIds.map((id) => `\`episode:${id}\``).join(", ")}`);
	}
	return truncateUtf8(`${lines.join("\n")}\n`, MAX_OUTCOME_SECTION_BYTES);
}

/**
 * Deterministic post-Goal consolidator ensuring terminal admin-owned Goals always leave an
 * episode-verified `/projects/goal-<notebookKey>/outcome-summary.md` artifact (and optional
 * `/projects/goal-<notebookKey>/procedural/<slug>.md` strategy card with independent idempotency)
 * inside their VFS write chroot.
 */
export class PostGoalConsolidator {
	readonly #pending = new Map<string, Promise<void>>();
	readonly #port: PostGoalConsolidatorPort;

	constructor(port: PostGoalConsolidatorPort) {
		this.#port = port;
	}

	async maybeConsolidateOutcome(
		goal: GoalRecord,
		explicitEpisodeIds?: readonly string[],
		options?: { readonly distillProceduralStrategy?: boolean | undefined },
	): Promise<void> {
		try {
			if (!isPostGoalTerminalStatus(goal.status)) return;
			if (goal.ownerIsAdmin === false) return;
			const actorId = `goal-outcome:${goal.id}:${goal.status}:v${goal.version}`;
			const prev = this.#pending.get(actorId) ?? Promise.resolve();
			const next = prev.then(() => this.#consolidate(goal, actorId, explicitEpisodeIds, options));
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

	async #consolidate(
		goal: GoalRecord,
		actorId: string,
		explicitEpisodeIds?: readonly string[],
		options?: { readonly distillProceduralStrategy?: boolean | undefined },
	): Promise<void> {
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
			const outcomeAlreadyWritten = await this.#port.hasRevisionWithActor({
				actorId,
				ownerId,
				vfsPath: OUTCOME_VFS_FILENAME,
			});
			const shouldDistill =
				(options?.distillProceduralStrategy ?? this.#port.distillProceduralStrategy ?? false) &&
				goal.ownerIsAdmin !== false;

			if (outcomeAlreadyWritten && !shouldDistill) {
				return;
			}

			const discovered =
				explicitEpisodeIds ??
				(await this.#port.listRecentEpisodeIds?.(goal.sessionId, 8).catch(() => [])) ??
				[];
			const sourceEpisodeIds = [
				...new Set(discovered.map((id) => id.trim()).filter((id) => id.length > 0)),
			];

			if (!outcomeAlreadyWritten) {
				const path = `/projects/${ownerId}/${OUTCOME_VFS_FILENAME}`;
				await this.#port.patch({
					actorId,
					actorKind: "system",
					content: buildOutcomeMarkdown(goal, sourceEpisodeIds),
					operation: "append",
					path,
					sessionId: goal.sessionId,
					...(sourceEpisodeIds.length === 0 ? {} : { sourceEpisodeIds }),
				});
				await this.#port.audit?.({
					action: "goal.notebook.outcome_consolidated",
					actorKind: "system",
					payload: { episodeCount: sourceEpisodeIds.length, path, status: goal.status },
					result: "ok",
					targetId: goal.id,
					targetKind: "goal",
				});
			}

			if (shouldDistill) {
				const distilled = distillProceduralStrategyCard({
					goal,
					projectOwnerId: ownerId,
					sourceEpisodeIds,
				});
				if (
					distilled.status === "accepted" &&
					distilled.path !== undefined &&
					distilled.vfsPath !== undefined &&
					distilled.content !== undefined
				) {
					const proceduralActorId = `${actorId}:procedural`;
					const proceduralAlreadyWritten = await this.#port.hasRevisionWithActor({
						actorId: proceduralActorId,
						ownerId,
						vfsPath: distilled.vfsPath,
					});
					if (!proceduralAlreadyWritten) {
						await this.#port.patch({
							actorId: proceduralActorId,
							actorKind: "system",
							content: distilled.content,
							operation: "append",
							path: distilled.path,
							sessionId: goal.sessionId,
							...(sourceEpisodeIds.length === 0 ? {} : { sourceEpisodeIds }),
						});
						await this.#port.audit?.({
							action: "goal.notebook.procedural_distilled",
							actorKind: "system",
							payload: {
								episodeCount: sourceEpisodeIds.length,
								outcome: distilled.outcome,
								path: distilled.path,
							},
							result: "ok",
							targetId: goal.id,
							targetKind: "goal",
						});
					}
				}
			}
		} catch (error) {
			this.#warn(goal, error);
		}
	}

	#warn(goal: GoalRecord, error: unknown): void {
		this.#port.log.warn("post-goal outcome consolidation failed", {
			error: error instanceof Error ? error.message : String(error),
			goalId: goal.id,
			status: goal.status,
		});
	}
}
