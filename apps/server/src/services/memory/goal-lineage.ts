import { and, eq, sql } from "drizzle-orm";
import type { ConversationPolicy } from "@tsukaima/contracts";
import { goals, users } from "@tsukaima/db";
import { notebookProjectOwnerId, resolveGoalNotebookKey } from "../goals/goal-notebook-key.ts";
import { chatSessionIds, loadSession } from "./session-ownership.ts";
import type { MemoryRuntimeContext } from "./types.ts";

/**
 * Everything the memory layer needs to know about a Goal session. Goals are isolated chat
 * objects, so reading the chat that started them (lineage) and addressing the shared
 * notebook are explicit, read-mostly capabilities resolved here instead of widening
 * `chatSessionIds`, which also backs mutation, warm state and anti-repetition windows.
 */
export interface GoalMemoryLineage {
	readonly goalId: string;
	readonly goalStatus: string;
	/** Notebook project mount owner id, `goal-<key>`. */
	readonly notebookOwnerId: string;
	readonly notebookKey: string;
	/** Notebooks are admin-owned: non-admin Goals can neither read nor write one. */
	readonly notebookAllowed: boolean;
	readonly originChatKind: string | null;
	/**
	 * Verified canonical `users.id` of the frozen owner, only for non-group origins. Group-origin
	 * Goals get no `user` memories at all so private data never reaches a group summary.
	 */
	readonly ownerUserId: string | null;
	readonly parentChatObjectId: string | null;
	/** Parent chat session when lineage is open (exists, memory enabled); otherwise null. */
	readonly parentSessionId: string | null;
	/** Sessions of the parent chat object (empty when the parent is gone or lineage is closed). */
	readonly parentSessionIds: readonly string[];
	/** Goal policy intersected with the parent's `memoryEnabled`/`sharedMemoryEnabled`. */
	readonly policy: ConversationPolicy;
}

export async function resolveGoalMemoryLineage(
	ctx: MemoryRuntimeContext,
	sessionId: string,
): Promise<GoalMemoryLineage | undefined> {
	const database = ctx.db();
	const [goal] = await database.select().from(goals).where(eq(goals.sessionId, sessionId)).limit(1);
	if (goal === undefined) return undefined;
	const ownPolicy = await ctx.policyService?.effectivePolicy(sessionId);
	if (ownPolicy === undefined) return undefined;

	const notebookKey =
		goal.notebookKey ??
		resolveGoalNotebookKey({
			adapterKind: goal.adapterKind,
			goalId: goal.id,
			originChatKind: goal.originChatKind,
			ownerPlatformId: goal.ownerPlatformId,
			ownerUserId: goal.ownerUserId,
			parentChatObjectId: goal.parentChatObjectId,
			targetId: goal.targetId,
		});
	if (goal.notebookKey === null) {
		// Conditional and version-neutral: a bump would make the runner discard an in-flight step.
		await database
			.update(goals)
			.set({ notebookKey })
			.where(and(eq(goals.id, goal.id), sql`${goals.notebookKey} IS NULL`));
	}

	let policy = ownPolicy;
	let parentSessionIds: readonly string[] = [];
	let parentSessionId: string | null = null;
	if (goal.parentSessionId !== null) {
		const parent = await loadSession(ctx, goal.parentSessionId);
		if (parent !== undefined && parent.kind !== "workspace" && parent.kind !== "goal") {
			const parentPolicy = await ctx.policyService?.effectivePolicy(parent.id);
			if (parentPolicy === undefined) return undefined;
			policy = {
				...ownPolicy,
				memoryEnabled: ownPolicy.memoryEnabled !== false && parentPolicy.memoryEnabled !== false,
				sharedMemoryEnabled:
					ownPolicy.sharedMemoryEnabled !== false && parentPolicy.sharedMemoryEnabled !== false,
			};
			if (policy.memoryEnabled !== false) {
				parentSessionId = parent.id;
				parentSessionIds = await chatSessionIds(ctx, parent.id);
			}
		}
	}

	let ownerUserId: string | null = null;
	if (goal.originChatKind !== "group" && goal.ownerUserId !== null && goal.ownerUserId !== "") {
		const [owner] = await database
			.select({ id: users.id })
			.from(users)
			.where(eq(users.id, goal.ownerUserId))
			.limit(1);
		ownerUserId = owner?.id ?? null;
	}

	return {
		goalId: goal.id,
		goalStatus: goal.status,
		notebookAllowed: goal.ownerIsAdmin === 1,
		notebookKey,
		notebookOwnerId: notebookProjectOwnerId(notebookKey),
		originChatKind: goal.originChatKind,
		ownerUserId,
		parentChatObjectId: goal.parentChatObjectId,
		parentSessionId,
		parentSessionIds,
		policy,
	};
}

/**
 * Sessions whose `conversation` memories a session may READ. For Goals this adds the parent
 * chat; every other kind keeps `chatSessionIds`. Never use this for ownership/mutation checks.
 */
export async function readableMemorySessionIds(
	ctx: MemoryRuntimeContext,
	sessionId: string,
): Promise<string[]> {
	const own = await chatSessionIds(ctx, sessionId);
	const session = await loadSession(ctx, sessionId);
	if (session?.kind !== "goal") return own;
	const lineage = await resolveGoalMemoryLineage(ctx, sessionId);
	if (lineage === undefined) return own;
	return [...new Set([...own, ...lineage.parentSessionIds])];
}

export type NotebookWriteDecision =
	| { readonly allowed: true; readonly lineage: GoalMemoryLineage }
	| { readonly allowed: false; readonly reason: string };

/**
 * Server-side write authorization for `project` VFS mounts. Chat sessions can never write them;
 * a Goal session may write exactly its own notebook, and only when its owner is an admin and
 * memory is enabled for both the Goal and its parent. Identity comes from the Goal row, never
 * from anything the model supplied.
 */
export async function authorizeProjectMountWrite(
	ctx: MemoryRuntimeContext,
	session: { readonly id: string; readonly kind: string },
	targetOwnerId: string,
): Promise<NotebookWriteDecision> {
	if (session.kind !== "goal") {
		return { allowed: false, reason: "Project VFS mounts are not writable from chat sessions." };
	}
	const lineage = await resolveGoalMemoryLineage(ctx, session.id);
	if (lineage === undefined) {
		return { allowed: false, reason: "Goal notebook is unavailable for this session." };
	}
	if (lineage.policy.memoryEnabled === false) {
		return { allowed: false, reason: "Memory is disabled for this conversation." };
	}
	if (!lineage.notebookAllowed) {
		return { allowed: false, reason: "Goal notebooks require an admin-owned Goal." };
	}
	if (targetOwnerId !== lineage.notebookOwnerId) {
		return { allowed: false, reason: "A Goal may only write its own notebook." };
	}
	return { allowed: true, lineage };
}
