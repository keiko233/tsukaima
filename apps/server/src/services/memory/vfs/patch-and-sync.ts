import { and, eq } from "drizzle-orm";
import {
	MEMORY_VFS_MAX_BODY_BYTES,
	type MemoryStatus,
	type MemoryVfsPatchInput,
	type MemoryVfsScope,
} from "@tsukaima/contracts";
import { memories, memoryVfsChunks, memoryVfsNodes, memoryVfsRevisions } from "@tsukaima/db";
import { readableMemorySessionIds } from "../goal-lineage.ts";
import { isCanonicalUser, recordAudit, warmKeyForSession } from "../session-ownership.ts";
import { normalizeOptionalIsoTimestamp } from "../temporal-anchors.ts";
import { nowIso, pinnedValue, snippet } from "../tokenizer-scoring.ts";
import type { MemoryRuntimeContext } from "../types.ts";
import { applySectionReplacement, extractMarkdownMetadata, normalizeNewlines } from "./markdown.ts";
import { resolveSessionMounts } from "./mounts-and-search.ts";
import {
	assertNotebookNodeQuota,
	authorizeVfsTargetWrite,
	NotebookWriteDenied,
	pruneNotebookRevisionBodies,
	withVfsNodeLock,
	type NotebookWriteAuthorization,
} from "./notebook-writes.ts";
import { formatMountPath, parsePathWithFragment, resolveTargetFileMount } from "./paths.ts";
import {
	computeVfsMemoryDedupeKey,
	supersedeVfsNodeTx,
	syncNodeChunksTx,
	syncVfsFromLegacyMemory,
	upsertLinkedLegacyMemoryTx,
	validateSourceEpisodeIdsTx,
} from "./sync-and-chunks.ts";

export { syncVfsFromLegacyMemory };

export interface MemoryVfsBitemporalOptions {
	readonly actorId?: string | undefined;
	readonly actorKind?: "agent" | "user" | "migration" | "system" | "task" | undefined;
	readonly sessionId: string;
	readonly sourceEpisodeIds?: readonly string[] | undefined;
	readonly supersedeNodeId?: string | undefined;
	readonly validFrom?: string | null | undefined;
	readonly validUntil?: string | null | undefined;
}

export interface MemoryVfsPatchOutput {
	readonly headingCount: number;
	readonly lineCount: number;
	readonly mountPath: string;
	readonly nodeId: string;
	readonly operation: MemoryVfsPatchInput["operation"];
	readonly revision: number;
	readonly scope: MemoryVfsScope;
	readonly sourceEpisodeIds?: readonly string[] | undefined;
	readonly status: MemoryStatus;
	readonly summary: string;
	readonly title: string;
	readonly validFrom?: string | null | undefined;
	readonly validUntil?: string | null | undefined;
}

function buildDiffPreview(previous: string | undefined, next: string, operation: string): string {
	const prevLines = previous === undefined ? 0 : previous.split("\n").length;
	const nextLines = next.split("\n").length;
	const head = snippet(next, 180);
	return `${operation}: ${prevLines} -> ${nextLines} lines | ${head}`;
}

export async function patchVfsDocument(
	ctx: MemoryRuntimeContext,
	input: MemoryVfsPatchInput & MemoryVfsBitemporalOptions,
): Promise<MemoryVfsPatchOutput> {
	const resolved = await resolveSessionMounts(ctx, input.sessionId);
	const parsedPath = parsePathWithFragment(input.path);
	let target = resolveTargetFileMount(parsedPath.rawPath, resolved.chatOwnerId);
	const actorKind = input.actorKind ?? "agent";
	const normalizedValidFrom = normalizeOptionalIsoTimestamp(input.validFrom, "validFrom");
	const normalizedValidUntil = normalizeOptionalIsoTimestamp(input.validUntil, "validUntil");

	let notebookWrite: NotebookWriteAuthorization | undefined;
	try {
		notebookWrite = await authorizeVfsTargetWrite(ctx, resolved.session, target);
	} catch (error) {
		if (error instanceof NotebookWriteDenied) {
			await ctx.audit?.({
				action: "memory.tool.denied",
				actorKind: "agent",
				payload: {
					conversationId: resolved.session.id,
					scope: target.scope,
					sessionKind: resolved.session.kind,
					vfsPath: target.vfsPath,
				},
				reason: error.message,
				result: "denied",
				targetKind: "memory",
			});
		}
		throw error;
	}
	const actorId = input.actorId ?? notebookWrite?.lineage.goalId ?? null;
	if (target.scope === "user") {
		if (!(await isCanonicalUser(ctx, target.ownerId))) {
			throw new Error(
				"User VFS mount requires an existing canonical user id; nicknames are not accepted.",
			);
		}
		if (resolved.session.kind === "group" && !resolved.participants.includes(target.ownerId)) {
			throw new Error("User VFS mount target must be a participant of this conversation.");
		}
	}

	const sharedContext = resolved.session.kind === "group";
	const sharedWritesAllowed = resolved.policy.sharedMemoryWriteEnabled !== false;
	if (sharedContext && !sharedWritesAllowed && target.scope !== "conversation") {
		if (input.operation !== "create") {
			throw new Error("Shared memory writes are disabled for this conversation.");
		}
		const demotedPath = `pending/${target.scope}-${target.vfsPath.replaceAll("/", "-")}`;
		target = {
			mountPath: formatMountPath("conversation", resolved.chatOwnerId, demotedPath),
			ownerId: resolved.chatOwnerId,
			scope: "conversation",
			vfsPath: demotedPath,
		};
	}

	const applyPatch = async (): Promise<MemoryVfsPatchOutput> => {
		const reviewRequired =
			notebookWrite === undefined &&
			(resolved.policy.memoryReviewRequired === true || (sharedContext && !sharedWritesAllowed));
		const targetStatus: MemoryStatus = reviewRequired ? "pending" : "active";
		const database = ctx.db();
		const now = nowIso(ctx.now());

		const [existing] = await database
			.select()
			.from(memoryVfsNodes)
			.where(
				and(
					eq(memoryVfsNodes.scope, target.scope),
					eq(memoryVfsNodes.ownerId, target.ownerId),
					eq(memoryVfsNodes.vfsPath, target.vfsPath),
				),
			)
			.limit(1);

		const isActiveExisting =
			existing !== undefined && existing.status !== "revoked" && existing.revokedAt === null;

		if (input.operation === "delete") {
			if (!isActiveExisting || existing === undefined) {
				throw new Error(`VFS file not found: '${target.mountPath}'.`);
			}
			const nextRevision = existing.revision + 1;
			database.transaction((tx) => {
				tx.update(memoryVfsNodes)
					.set({
						revision: nextRevision,
						revokedAt: now,
						status: "revoked",
						updatedAt: now,
					})
					.where(eq(memoryVfsNodes.id, existing.id))
					.run();
				tx.delete(memoryVfsChunks).where(eq(memoryVfsChunks.nodeId, existing.id)).run();
				tx.insert(memoryVfsRevisions)
					.values({
						actorId,
						actorKind,
						createdAt: now,
						diffPreview: `delete: ${existing.vfsPath}`,
						id: `vfsrev_${ctx.id()}`,
						nodeId: existing.id,
						operation: "delete",
						previousBody: existing.markdownBody,
						revision: nextRevision,
						sourceConversationId: resolved.session.id,
						summary: existing.summary,
					})
					.run();
				if (existing.legacyMemoryId !== null) {
					tx.update(memories)
						.set({ revokedAt: now, status: "revoked", updatedAt: now })
						.where(eq(memories.id, existing.legacyMemoryId))
						.run();
				}
			});
			if (existing.status === "pending" && existing.legacyMemoryId !== null) {
				ctx.onPendingChanged?.();
			}
			await recordAudit(
				ctx,
				"memory.vfs.delete",
				{ id: existing.id, kind: existing.kind, scope: existing.scope, status: "revoked" },
				"ok",
			);
			return {
				headingCount: 0,
				lineCount: 0,
				mountPath: target.mountPath,
				nodeId: existing.id,
				operation: "delete",
				revision: nextRevision,
				scope: target.scope,
				status: "revoked",
				summary: existing.summary,
				title: existing.title,
			};
		}

		let nextBody: string;
		switch (input.operation) {
			case "create": {
				if (isActiveExisting) {
					throw new Error(
						`VFS file '${target.mountPath}' already exists; use overwrite, append, replace_text, or replace_section.`,
					);
				}
				if (input.content === undefined || input.content.trim().length === 0) {
					throw new Error("content is required for mem_patch create.");
				}
				nextBody = `${normalizeNewlines(input.content).trimEnd()}\n`;
				break;
			}
			case "overwrite": {
				if (input.content === undefined || input.content.trim().length === 0) {
					throw new Error("content is required for mem_patch overwrite.");
				}
				nextBody = `${normalizeNewlines(input.content).trimEnd()}\n`;
				break;
			}
			case "append": {
				if (input.content === undefined || input.content.trim().length === 0) {
					throw new Error("content is required for mem_patch append.");
				}
				const base = isActiveExisting && existing !== undefined ? existing.markdownBody : "";
				nextBody =
					base.trim().length === 0
						? `${normalizeNewlines(input.content).trimEnd()}\n`
						: `${normalizeNewlines(base).trimEnd()}\n\n${normalizeNewlines(input.content).trimEnd()}\n`;
				break;
			}
			case "replace_text": {
				if (!isActiveExisting || existing === undefined) {
					throw new Error(`VFS file not found: '${target.mountPath}'.`);
				}
				if (input.oldText === undefined || input.oldText.length === 0) {
					throw new Error("oldText is required for mem_patch replace_text.");
				}
				if (input.newText === undefined) {
					throw new Error("newText is required for mem_patch replace_text.");
				}
				const currentBody = normalizeNewlines(existing.markdownBody);
				const needle = normalizeNewlines(input.oldText);
				const firstIdx = currentBody.indexOf(needle);
				if (firstIdx === -1) {
					throw new Error("oldText was not found in target VFS file; read the file first.");
				}
				const secondIdx = currentBody.indexOf(needle, firstIdx + needle.length);
				if (secondIdx !== -1) {
					throw new Error("oldText matched multiple locations; provide more surrounding context.");
				}
				nextBody = `${(
					currentBody.slice(0, firstIdx) +
					normalizeNewlines(input.newText) +
					currentBody.slice(firstIdx + needle.length)
				).trimEnd()}\n`;
				break;
			}
			case "replace_section": {
				const heading = input.heading ?? parsedPath.section;
				if (heading === undefined || heading.trim().length === 0) {
					throw new Error("heading (or path#section) is required for mem_patch replace_section.");
				}
				if (input.content === undefined) {
					throw new Error("content is required for mem_patch replace_section.");
				}
				if (!isActiveExisting || existing === undefined) {
					const cleanHeading = heading.trim().replace(/^#+\s*/u, "");
					nextBody = `# ${input.title ?? cleanHeading}\n\n## ${cleanHeading}\n\n${normalizeNewlines(input.content).trim()}\n`;
				} else {
					nextBody = applySectionReplacement(existing.markdownBody, heading, input.content);
				}
				break;
			}
		}

		if (Buffer.byteLength(nextBody, "utf8") > MEMORY_VFS_MAX_BODY_BYTES) {
			throw new Error(`VFS file exceeds maximum size of ${MEMORY_VFS_MAX_BODY_BYTES} bytes.`);
		}

		const fallbackTitle = (target.vfsPath.split("/").at(-1) ?? "note.md").replace(/\.md$/iu, "");
		const metadata = extractMarkdownMetadata(nextBody, fallbackTitle, input.title, input.summary);
		const kind =
			notebookWrite !== undefined
				? "fact"
				: target.vfsPath === "state/warm-state.md"
					? "summary"
					: (input.kind ?? existing?.kind ?? target.vfsPath.split("/")[0] ?? "fact");
		const visibility =
			target.scope === "global" || target.scope === "persona" || target.scope === "user"
				? "shared"
				: "private";
		const importance = input.importance ?? existing?.importance ?? 0.6;
		const confidence =
			notebookWrite === undefined ? (input.confidence ?? existing?.confidence ?? 0.85) : 1;
		const defaultPinned = notebookWrite !== undefined && target.vfsPath === "index.md" ? 1 : 0;
		const pinned =
			input.pinned === undefined ? (existing?.pinned ?? defaultPinned) : pinnedValue(input.pinned);
		const expiresAt =
			notebookWrite !== undefined
				? null
				: input.expiresAt === undefined
					? (existing?.expiresAt ?? null)
					: input.expiresAt;

		if (existing === undefined && notebookWrite !== undefined) {
			await assertNotebookNodeQuota(ctx, target.ownerId);
		}

		const dedupeKey =
			target.scope === "conversation" && target.vfsPath === "state/warm-state.md"
				? await warmKeyForSession(ctx, resolved.session)
				: computeVfsMemoryDedupeKey({
						conversationId: target.scope === "conversation" ? resolved.session.id : null,
						kind,
						ownerId: target.ownerId,
						scope: target.scope,
						summary: metadata.summary,
						vfsPath: target.vfsPath,
					});
		const readableConversationIds =
			input.sourceEpisodeIds !== undefined && input.sourceEpisodeIds.length > 0
				? await readableMemorySessionIds(ctx, resolved.session.id)
				: [];

		const txOutcome = database.transaction((tx) => {
			const verifiedEpisodes =
				input.sourceEpisodeIds === undefined
					? undefined
					: validateSourceEpisodeIdsTx(tx, {
							episodeIds: input.sourceEpisodeIds,
							ownerId: target.ownerId,
							readableConversationIds,
							scope: target.scope,
						});
			const mergedEpisodes =
				verifiedEpisodes === undefined
					? (existing?.sourceEpisodeIdsJson ?? "[]")
					: JSON.stringify(verifiedEpisodes);
			const validFrom =
				normalizedValidFrom === undefined ? (existing?.validFrom ?? now) : normalizedValidFrom;
			const validUntil =
				normalizedValidUntil === undefined ? (existing?.validUntil ?? null) : normalizedValidUntil;

			const legacyMemoryId = upsertLinkedLegacyMemoryTx(tx, {
				confidence,
				content: nextBody.trim(),
				createdBy: actorKind,
				dedupeKey,
				existingLegacyId: existing?.legacyMemoryId ?? null,
				expiresAt,
				idFactory: () => ctx.id(),
				importance,
				kind,
				now,
				ownerId: target.ownerId,
				pinned,
				scope: target.scope,
				sessionId: resolved.session.id,
				status: targetStatus,
				summary: metadata.summary,
				vfsPath: target.vfsPath,
				visibility,
			});

			const nodeId = existing?.id ?? `vfs_${legacyMemoryId}`;
			const nextRevision = (existing?.revision ?? 0) + 1;
			const headingsJson = JSON.stringify(metadata.headings);

			if (existing === undefined) {
				tx.insert(memoryVfsNodes)
					.values({
						confidence,
						createdAt: now,
						createdBy: actorKind,
						expiresAt,
						headingsJson,
						id: nodeId,
						importance,
						kind,
						legacyMemoryId,
						markdownBody: nextBody,
						ownerId: target.ownerId,
						pinned,
						revision: nextRevision,
						revokedAt: null,
						scope: target.scope,
						sourceConversationId: resolved.session.id,
						sourceEpisodeIdsJson: mergedEpisodes,
						status: targetStatus,
						summary: metadata.summary,
						supersededById: null,
						title: metadata.title,
						updatedAt: now,
						validFrom,
						validUntil,
						vfsPath: target.vfsPath,
						visibility,
					})
					.run();
			} else {
				const updated = tx
					.update(memoryVfsNodes)
					.set({
						confidence,
						expiresAt,
						headingsJson,
						importance,
						kind,
						legacyMemoryId,
						markdownBody: nextBody,
						pinned,
						revision: nextRevision,
						revokedAt: null,
						sourceConversationId: resolved.session.id,
						sourceEpisodeIdsJson: mergedEpisodes,
						status: targetStatus,
						summary: metadata.summary,
						supersededById: isActiveExisting ? existing.supersededById : null,
						title: metadata.title,
						updatedAt: now,
						validFrom,
						validUntil,
						visibility,
					})
					.where(
						and(eq(memoryVfsNodes.id, existing.id), eq(memoryVfsNodes.revision, existing.revision)),
					)
					.returning({ id: memoryVfsNodes.id })
					.all();
				if (updated.length === 0) {
					throw new Error("VFS file changed concurrently; read it again and retry.");
				}
			}

			tx.insert(memoryVfsRevisions)
				.values({
					actorId,
					actorKind,
					createdAt: now,
					diffPreview: buildDiffPreview(existing?.markdownBody, nextBody, input.operation),
					id: `vfsrev_${ctx.id()}`,
					nodeId,
					operation: input.operation,
					previousBody: existing?.markdownBody ?? null,
					revision: nextRevision,
					sourceConversationId: resolved.session.id,
					summary: metadata.summary,
				})
				.run();

			if (targetStatus === "active") {
				syncNodeChunksTx(tx, {
					idFactory: () => ctx.id(),
					markdownBody: nextBody,
					nodeId,
					now,
					summary: metadata.summary,
					title: metadata.title,
				});
			}

			if (input.supersedeNodeId !== undefined) {
				supersedeVfsNodeTx(tx, {
					newNodeId: nodeId,
					now,
					ownerId: target.ownerId,
					scope: target.scope,
					supersedeNodeId: input.supersedeNodeId,
				});
			}

			return {
				nextRevision,
				nodeId,
				sourceEpisodeIds: JSON.parse(mergedEpisodes) as string[],
				validFrom,
				validUntil,
			};
		});

		if (notebookWrite !== undefined) await pruneNotebookRevisionBodies(ctx, txOutcome.nodeId);

		if (targetStatus === "pending" || existing?.status === "pending") {
			ctx.onPendingChanged?.();
		}

		void ctx.scheduleEmbeddingBackfill();
		await recordAudit(
			ctx,
			`memory.vfs.${input.operation}`,
			{ id: txOutcome.nodeId, kind, scope: target.scope, status: targetStatus },
			"ok",
		);
		if (notebookWrite !== undefined && actorKind !== "system") {
			try {
				ctx.onNotebookPatched?.({
					goalId: notebookWrite.lineage.goalId,
					ownerId: target.ownerId,
					sessionId: resolved.session.id,
				});
			} catch {
				// A nudge hint must never fail a successful notebook write.
			}
		}

		return {
			headingCount: metadata.headings.length,
			lineCount: metadata.lineCount,
			mountPath: target.mountPath,
			nodeId: txOutcome.nodeId,
			operation: input.operation,
			revision: txOutcome.nextRevision,
			scope: target.scope,
			sourceEpisodeIds: txOutcome.sourceEpisodeIds,
			status: targetStatus,
			summary: metadata.summary,
			title: metadata.title,
			validFrom: txOutcome.validFrom,
			validUntil: txOutcome.validUntil,
		};
	};
	return notebookWrite === undefined
		? applyPatch()
		: withVfsNodeLock(`project:${target.ownerId}:${target.vfsPath}`, applyPatch);
}
