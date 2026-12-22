import { and, eq } from "drizzle-orm";
import { memoryVfsNodes, memoryVfsRevisions, type TsukaimaDatabase } from "@tsukaima/db";
import type { AuditEntry } from "@tsukaima/sdk";
import type { Logger } from "../logging.ts";
import type { GoalNotebookWriterPort } from "../services/goals/goal-notebook-writer.ts";
import type { PostGoalConsolidatorPort } from "../services/goals/post-goal-consolidator.ts";
import type { MemoryService } from "../services/memory-service.ts";

/**
 * Lifecycle implementation of the writer's narrow port. Memory is late-bound because the
 * coordinator is constructed while the execution graph is still being assembled.
 */
export function createGoalNotebookWriterPort(input: {
	readonly audit?: ((entry: AuditEntry) => Promise<void> | void) | undefined;
	readonly database: () => TsukaimaDatabase | undefined;
	readonly log: Logger;
	readonly memory: () => MemoryService | undefined;
}): GoalNotebookWriterPort & PostGoalConsolidatorPort {
	return {
		audit: input.audit,
		log: input.log,
		async listRecentEpisodeIds(sessionId, limit = 8) {
			const memory = input.memory();
			if (memory === undefined) return [];
			return memory.listRecentEpisodeIds(sessionId, limit);
		},
		async hasRevisionWithActor({ actorId, ownerId, vfsPath }) {
			const database = input.database();
			if (database === undefined) return false;
			const [row] = await database
				.select({ id: memoryVfsRevisions.id })
				.from(memoryVfsRevisions)
				.innerJoin(memoryVfsNodes, eq(memoryVfsRevisions.nodeId, memoryVfsNodes.id))
				.where(
					and(
						eq(memoryVfsNodes.scope, "project"),
						eq(memoryVfsNodes.ownerId, ownerId),
						eq(memoryVfsNodes.vfsPath, vfsPath),
						eq(memoryVfsRevisions.actorId, actorId),
					),
				)
				.limit(1);
			return row !== undefined;
		},
		async patch(patchInput) {
			const memory = input.memory();
			if (memory === undefined) throw new Error("Memory service is not ready");
			return memory.vfs.patch(patchInput);
		},
	};
}
