import { and, eq, isNull, ne, sql } from "drizzle-orm";
import type { MemoryVfsScope } from "@tsukaima/contracts";
import { memoryVfsNodes, memoryVfsRevisions } from "@tsukaima/db";
import { authorizeProjectMountWrite, type GoalMemoryLineage } from "../goal-lineage.ts";
import type { MemoryRuntimeContext } from "../types.ts";

/** Hard cap on active files per Goal notebook so a runaway agent cannot grow it unbounded. */
export const GOAL_NOTEBOOK_MAX_NODES = 200;
/** Revisions that keep their `previous_body`; older rows keep the audit trail without the body. */
export const GOAL_NOTEBOOK_REVISION_BODIES = 20;

const NOTEBOOK_PATH_PATTERN = /^[a-z0-9][a-z0-9._-]*(?:\/[a-z0-9][a-z0-9._-]*)*\.md$/;

const locks = new Map<string, Promise<unknown>>();

/**
 * Serializes work per key inside this process. Two Goals can share a notebook, and a patch is a
 * read-modify-write across several statements, so without this concurrent appends lose edits and
 * duplicate revision numbers.
 */
export async function withVfsNodeLock<T>(key: string, run: () => Promise<T>): Promise<T> {
	const previous = locks.get(key) ?? Promise.resolve();
	const next = previous.then(run, run);
	const tail = next.catch(() => undefined);
	locks.set(key, tail);
	try {
		return await next;
	} finally {
		if (locks.get(key) === tail) locks.delete(key);
	}
}

export interface NotebookWriteAuthorization {
	readonly lineage: GoalMemoryLineage;
}

export class NotebookWriteDenied extends Error {}

/**
 * Chroot for Goal sessions: they may patch only their own notebook (`project` scope, owner
 * `goal-<key>`). Chat sessions may never write a `project` mount. Returns the lineage for an
 * authorized notebook write, `undefined` for every other (non-project) target of a non-Goal
 * session, and throws {@link NotebookWriteDenied} otherwise.
 */
export async function authorizeVfsTargetWrite(
	ctx: MemoryRuntimeContext,
	session: { readonly id: string; readonly kind: string },
	target: { readonly ownerId: string; readonly scope: MemoryVfsScope; readonly vfsPath: string },
): Promise<NotebookWriteAuthorization | undefined> {
	if (target.scope !== "project") {
		if (session.kind === "goal") {
			throw new NotebookWriteDenied(
				"A Goal may only write its own notebook (/projects/goal-<key>/).",
			);
		}
		return undefined;
	}
	const decision = await authorizeProjectMountWrite(ctx, session, target.ownerId);
	if (!decision.allowed) throw new NotebookWriteDenied(decision.reason);
	// Lowercase ASCII only: case/extension variants must not shadow `index.md` or `log/<id>.md`.
	if (!NOTEBOOK_PATH_PATTERN.test(target.vfsPath)) {
		throw new NotebookWriteDenied(
			"Notebook paths must be lowercase ASCII (a-z, 0-9, '.', '_', '-') ending in '.md'.",
		);
	}
	return { lineage: decision.lineage };
}

export async function assertNotebookNodeQuota(
	ctx: MemoryRuntimeContext,
	ownerId: string,
): Promise<void> {
	const [row] = await ctx
		.db()
		.select({ total: sql<number>`count(*)` })
		.from(memoryVfsNodes)
		.where(
			and(
				eq(memoryVfsNodes.scope, "project"),
				eq(memoryVfsNodes.ownerId, ownerId),
				ne(memoryVfsNodes.status, "revoked"),
				isNull(memoryVfsNodes.revokedAt),
			),
		);
	if ((row?.total ?? 0) >= GOAL_NOTEBOOK_MAX_NODES) {
		throw new NotebookWriteDenied(
			`Notebook is full (${GOAL_NOTEBOOK_MAX_NODES} files); append to or overwrite an existing file instead.`,
		);
	}
}

/** Drops `previous_body` from all but the newest revisions of a node (keeps the audit rows). */
export async function pruneNotebookRevisionBodies(
	ctx: MemoryRuntimeContext,
	nodeId: string,
): Promise<void> {
	await ctx
		.db()
		.update(memoryVfsRevisions)
		.set({ previousBody: null })
		.where(
			and(
				eq(memoryVfsRevisions.nodeId, nodeId),
				sql`${memoryVfsRevisions.id} NOT IN (SELECT id FROM memory_vfs_revisions WHERE node_id = ${nodeId} ORDER BY revision DESC, created_at DESC LIMIT ${GOAL_NOTEBOOK_REVISION_BODIES})`,
			),
		);
}
