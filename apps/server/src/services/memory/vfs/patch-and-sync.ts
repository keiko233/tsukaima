import { and, eq } from "drizzle-orm";
import {
	MEMORY_VFS_MAX_BODY_BYTES,
	type MemoryScope,
	type MemoryStatus,
	type MemoryVfsPatchInput,
	type MemoryVfsScope,
} from "@tsukaima/contracts";
import { memories, memoryVfsNodes, memoryVfsRevisions } from "@tsukaima/db";
import {
	isCanonicalUser,
	loadSession,
	recordAudit,
	warmKeyForSession,
} from "../session-ownership.ts";
import { computeMemoryDedupeKey, nowIso, pinnedValue, snippet } from "../tokenizer-scoring.ts";
import type { MemoryRow, MemoryRuntimeContext } from "../types.ts";
import {
	applySectionReplacement,
	extractMarkdownMetadata,
	normalizeNewlines,
	parseMarkdownHeadings,
} from "./markdown.ts";
import { chatOwnerIdForSession, resolveSessionMounts } from "./mounts-and-search.ts";
import {
	assertNotebookNodeQuota,
	authorizeVfsTargetWrite,
	NotebookWriteDenied,
	pruneNotebookRevisionBodies,
	withVfsNodeLock,
	type NotebookWriteAuthorization,
} from "./notebook-writes.ts";
import {
	formatMountPath,
	parsePathWithFragment,
	resolveTargetFileMount,
	sanitizeSlugSegment,
} from "./paths.ts";

export interface MemoryVfsPatchOutput {
	readonly headingCount: number;
	readonly lineCount: number;
	readonly mountPath: string;
	readonly nodeId: string;
	readonly operation: MemoryVfsPatchInput["operation"];
	readonly revision: number;
	readonly scope: MemoryVfsScope;
	readonly status: MemoryStatus;
	readonly summary: string;
	readonly title: string;
}

function buildDiffPreview(previous: string | undefined, next: string, operation: string): string {
	const prevLines = previous === undefined ? 0 : previous.split("\n").length;
	const nextLines = next.split("\n").length;
	const head = snippet(next, 180);
	return `${operation}: ${prevLines} -> ${nextLines} lines | ${head}`;
}

async function upsertLinkedLegacyMemory(
	ctx: MemoryRuntimeContext,
	input: {
		readonly confidence: number;
		readonly content: string;
		readonly createdBy: "agent" | "user" | "migration" | "system" | "task";
		readonly existingLegacyId: string | null;
		readonly expiresAt: string | null;
		readonly importance: number;
		readonly kind: string;
		readonly now: string;
		readonly ownerId: string;
		readonly pinned: number;
		readonly scope: MemoryVfsScope;
		readonly session: { chatObjectId: string | null; id: string; kind: string };
		readonly status: MemoryStatus;
		readonly summary: string;
		readonly vfsPath: string;
		readonly visibility: string;
	},
): Promise<string> {
	const database = ctx.db();
	const conversationId = input.scope === "conversation" ? input.session.id : null;
	const subjectUserId = input.scope === "user" ? input.ownerId : null;
	const projectId = input.scope === "project" ? input.ownerId : null;
	const dedupeKey =
		input.scope === "conversation" && input.vfsPath === "state/warm-state.md"
			? await warmKeyForSession(ctx, input.session)
			: computeMemoryDedupeKey({
					conversationId,
					kind: input.kind,
					projectId,
					scope: input.scope,
					subjectUserId,
					text: `${input.vfsPath}:${input.summary}`,
				});

	if (input.existingLegacyId !== null) {
		const [updated] = await database
			.update(memories)
			.set({
				confidence: input.confidence,
				content: input.content,
				dedupeKey,
				embeddingJson: null,
				embeddingModel: null,
				expiresAt: input.expiresAt,
				importance: input.importance,
				kind: input.kind,
				pinned: input.pinned,
				revokedAt: null,
				status: input.status,
				summary: input.summary,
				updatedAt: input.now,
				visibility: input.visibility,
			})
			.where(eq(memories.id, input.existingLegacyId))
			.returning({ id: memories.id });
		if (updated !== undefined) return updated.id;
	}

	const id = ctx.id();
	await database.insert(memories).values({
		confidence: input.confidence,
		content: input.content,
		conversationId,
		createdAt: input.now,
		createdBy: input.createdBy,
		dedupeKey,
		evidenceJson: JSON.stringify({ source: "memory_vfs", vfsPath: input.vfsPath }),
		expiresAt: input.expiresAt,
		id,
		importance: input.importance,
		kind: input.kind,
		pinned: input.pinned,
		projectId,
		revokedAt: null,
		scope: input.scope as MemoryScope,
		sourceConversationId: input.session.id,
		status: input.status,
		subjectUserId,
		summary: input.summary,
		updatedAt: input.now,
		visibility: input.visibility,
	});
	return id;
}

export async function patchVfsDocument(
	ctx: MemoryRuntimeContext,
	input: MemoryVfsPatchInput & {
		readonly actorId?: string | undefined;
		readonly actorKind?: "agent" | "user" | "migration" | "system" | "task" | undefined;
		readonly sessionId: string;
	},
): Promise<MemoryVfsPatchOutput> {
	const resolved = await resolveSessionMounts(ctx, input.sessionId);
	const parsedPath = parsePathWithFragment(input.path);
	let target = resolveTargetFileMount(parsedPath.rawPath, resolved.chatOwnerId);
	const actorKind = input.actorKind ?? "agent";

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
		// An admin-owned Goal's own notebook is never review-gated: pending files are hidden from
		// tree/grep and expire, which would silently lose the notes.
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
			await database
				.update(memoryVfsNodes)
				.set({
					revision: nextRevision,
					revokedAt: now,
					status: "revoked",
					updatedAt: now,
				})
				.where(eq(memoryVfsNodes.id, existing.id));
			await database.insert(memoryVfsRevisions).values({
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
			});
			if (existing.legacyMemoryId !== null) {
				await database
					.update(memories)
					.set({ revokedAt: now, status: "revoked", updatedAt: now })
					.where(eq(memories.id, existing.legacyMemoryId));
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
		// Notebook files are always `fact`: a first-segment kind such as `todo` would make hygiene
		// auto-expire them after 30 days.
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
		// Notebook notes are durable playbooks: a model-supplied decay or expiry must not erase them.
		const expiresAt =
			notebookWrite !== undefined
				? null
				: input.expiresAt === undefined
					? (existing?.expiresAt ?? null)
					: input.expiresAt;

		if (existing === undefined && notebookWrite !== undefined) {
			await assertNotebookNodeQuota(ctx, target.ownerId);
		}
		const legacyMemoryId = await upsertLinkedLegacyMemory(ctx, {
			confidence,
			content: nextBody.trim(),
			createdBy: actorKind,
			existingLegacyId: existing?.legacyMemoryId ?? null,
			expiresAt,
			importance,
			kind,
			now,
			ownerId: target.ownerId,
			pinned,
			scope: target.scope,
			session: resolved.session,
			status: targetStatus,
			summary: metadata.summary,
			vfsPath: target.vfsPath,
			visibility,
		});

		const nodeId = existing?.id ?? `vfs_${legacyMemoryId}`;
		const nextRevision = (existing?.revision ?? 0) + 1;
		const headingsJson = JSON.stringify(metadata.headings);

		if (existing === undefined) {
			await database.insert(memoryVfsNodes).values({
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
				status: targetStatus,
				summary: metadata.summary,
				title: metadata.title,
				updatedAt: now,
				vfsPath: target.vfsPath,
				visibility,
			});
		} else {
			const updated = await database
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
					status: targetStatus,
					summary: metadata.summary,
					title: metadata.title,
					updatedAt: now,
					visibility,
				})
				.where(
					and(eq(memoryVfsNodes.id, existing.id), eq(memoryVfsNodes.revision, existing.revision)),
				)
				.returning({ id: memoryVfsNodes.id });
			if (updated.length === 0) {
				throw new Error("VFS file changed concurrently; read it again and retry.");
			}
		}

		await database.insert(memoryVfsRevisions).values({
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
		});
		if (notebookWrite !== undefined) await pruneNotebookRevisionBodies(ctx, nodeId);

		void ctx.scheduleEmbeddingBackfill();
		await recordAudit(
			ctx,
			`memory.vfs.${input.operation}`,
			{ id: nodeId, kind, scope: target.scope, status: targetStatus },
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
			nodeId,
			operation: input.operation,
			revision: nextRevision,
			scope: target.scope,
			status: targetStatus,
			summary: metadata.summary,
			title: metadata.title,
		};
	};
	return notebookWrite === undefined
		? applyPatch()
		: withVfsNodeLock(`project:${target.ownerId}:${target.vfsPath}`, applyPatch);
}

export async function syncVfsFromLegacyMemory(
	ctx: MemoryRuntimeContext,
	row: MemoryRow,
): Promise<void> {
	try {
		const database = ctx.db();
		const vfsScope: MemoryVfsScope = row.scope === "ephemeral" ? "conversation" : row.scope;
		let ownerId = "_";
		if (vfsScope === "user") {
			ownerId = row.subjectUserId ?? "_";
		} else if (vfsScope === "project") {
			ownerId = row.projectId ?? "_";
		} else if (vfsScope === "conversation") {
			if (row.conversationId !== null) {
				const session = await loadSession(ctx, row.conversationId);
				ownerId =
					session !== undefined
						? await chatOwnerIdForSession(ctx, session)
						: `session:${row.conversationId}`;
			}
		}

		const isActiveWarm =
			row.kind === "summary" &&
			row.dedupeKey?.startsWith("warm:") === true &&
			row.status === "active" &&
			row.revokedAt === null;
		const defaultVfsPath = isActiveWarm
			? "state/warm-state.md"
			: `${sanitizeSlugSegment(row.kind, "fact")}/${sanitizeSlugSegment(row.id, "memory")}.md`;

		const [existingByLegacy] = await database
			.select()
			.from(memoryVfsNodes)
			.where(eq(memoryVfsNodes.legacyMemoryId, row.id))
			.limit(1);

		const title = row.summary.trim().slice(0, 120) || row.kind;
		const bodyHasHeading = /^\s*#{1,4}\s+/u.test(row.content);
		const markdownBody = bodyHasHeading
			? `${normalizeNewlines(row.content).trimEnd()}\n`
			: `# ${title}\n\n${normalizeNewlines(row.content).trimEnd()}\n`;
		const headingsJson = JSON.stringify(parseMarkdownHeadings(markdownBody));

		if (existingByLegacy !== undefined) {
			let nextVfsPath = existingByLegacy.vfsPath;
			if (existingByLegacy.vfsPath === "state/warm-state.md" && !isActiveWarm) {
				nextVfsPath = `${sanitizeSlugSegment(row.kind, "summary")}/${sanitizeSlugSegment(row.id, "warm")}.md`;
			}
			await database
				.update(memoryVfsNodes)
				.set({
					confidence: row.confidence,
					expiresAt: row.expiresAt,
					headingsJson,
					importance: row.importance,
					kind: row.kind,
					markdownBody,
					ownerId,
					pinned: row.pinned,
					revision: existingByLegacy.revision + 1,
					revokedAt: row.revokedAt,
					scope: vfsScope,
					status: row.status,
					summary: row.summary.slice(0, 400),
					title,
					updatedAt: row.updatedAt,
					vfsPath: nextVfsPath,
					visibility: row.visibility,
				})
				.where(eq(memoryVfsNodes.id, existingByLegacy.id));
			return;
		}

		if (isActiveWarm) {
			const [existingWarmSlot] = await database
				.select()
				.from(memoryVfsNodes)
				.where(
					and(
						eq(memoryVfsNodes.scope, vfsScope),
						eq(memoryVfsNodes.ownerId, ownerId),
						eq(memoryVfsNodes.vfsPath, "state/warm-state.md"),
					),
				)
				.limit(1);
			if (existingWarmSlot !== undefined) {
				await database
					.update(memoryVfsNodes)
					.set({
						confidence: row.confidence,
						expiresAt: row.expiresAt,
						headingsJson,
						importance: row.importance,
						kind: row.kind,
						legacyMemoryId: row.id,
						markdownBody,
						pinned: row.pinned,
						revision: existingWarmSlot.revision + 1,
						revokedAt: row.revokedAt,
						status: row.status,
						summary: row.summary.slice(0, 400),
						title,
						updatedAt: row.updatedAt,
						visibility: row.visibility,
					})
					.where(eq(memoryVfsNodes.id, existingWarmSlot.id));
				return;
			}
		}

		await database
			.insert(memoryVfsNodes)
			.values({
				confidence: row.confidence,
				createdAt: row.createdAt,
				createdBy: row.createdBy,
				expiresAt: row.expiresAt,
				headingsJson,
				id: `vfs_${row.id}`,
				importance: row.importance,
				kind: row.kind,
				legacyMemoryId: row.id,
				markdownBody,
				ownerId,
				pinned: row.pinned,
				revision: 1,
				revokedAt: row.revokedAt,
				scope: vfsScope,
				sourceConversationId: row.sourceConversationId ?? row.conversationId,
				status: row.status,
				summary: row.summary.slice(0, 400),
				title,
				updatedAt: row.updatedAt,
				vfsPath: defaultVfsPath,
				visibility: row.visibility,
			})
			.onConflictDoNothing();
	} catch (error) {
		ctx.logger.debug("memory vfs legacy sync skipped", {
			error: error instanceof Error ? error.message : String(error),
			memoryId: row.id,
		});
	}
}
