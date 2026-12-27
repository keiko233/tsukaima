import type { UpgradeCheck, UpgradeRecord } from "@tsukaima/contracts";
import type { runtimeUpgrades } from "@tsukaima/db";

type UpgradeRow = typeof runtimeUpgrades.$inferSelect;

export function toRecord(row: UpgradeRow): UpgradeRecord {
	return {
		ahead: row.ahead,
		autoFinalize: row.autoFinalize,
		behind: row.behind,
		branch: row.branch,
		completedAt: row.completedAtMs === null ? null : new Date(row.completedAtMs).toISOString(),
		createdAt: new Date(row.createdAtMs).toISOString(),
		currentCommit: row.currentCommit,
		currentVersion: row.currentVersion,
		error: row.error,
		id: row.id,
		mode: row.mode,
		remote: row.remote,
		restartId: row.restartId,
		status: row.status,
		targetCommit: row.targetCommit,
		targetVersion: row.targetVersion,
		taskId: row.taskId,
		updatedAt: new Date(row.updatedAtMs).toISOString(),
		upstreamRef: row.upstreamRef,
		workspaceSessionId: row.workspaceSessionId,
		worktreePath: row.worktreePath,
	};
}

export function upgradeModeFor(
	check: Pick<UpgradeCheck, "ahead" | "behind" | "dirty">,
): "fast_forward" | "workspace" | "none" {
	if (check.behind === 0) return "none";
	if (check.ahead > 0) return "workspace";
	return "fast_forward";
}
