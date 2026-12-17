import type { GoalRecord } from "@tsukaima/contracts";
import { goalNotebookInfo, type GoalNotebookInfo } from "./goal-notebook-prompt.ts";

export interface GoalNotebookMountPort {
	resolveSessionMounts(sessionId: string): Promise<{
		readonly mounts: readonly {
			readonly ownerId: string;
			readonly readOnly?: boolean | undefined;
			readonly scope: string;
		}[];
	}>;
}

/**
 * The notebook is advertised to the model only when the server would let this step write it. Asking
 * the mount resolver (rather than re-deriving the policy) keeps the prompt aligned with enforcement.
 */
export function createGoalNotebookResolver(port: () => GoalNotebookMountPort | undefined) {
	return async (goal: GoalRecord): Promise<GoalNotebookInfo | undefined> => {
		const mounts = await port()?.resolveSessionMounts(goal.sessionId);
		const mount = mounts?.mounts.find(
			(entry) =>
				entry.scope === "project" && entry.readOnly !== true && entry.ownerId.startsWith("goal-"),
		);
		return mount === undefined ? undefined : goalNotebookInfo(mount.ownerId.slice("goal-".length));
	};
}
