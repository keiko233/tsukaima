import { desc, eq, inArray } from "drizzle-orm";
import {
	ApprovalError,
	type GitCli,
	type IterationTask,
	type IterationTaskPatch,
	type DeploymentProposalStatus,
	type DeploymentProposal,
	type ApprovalRequest,
} from "@tsukaima/coding";
import type { WorkspaceListProposal, WorkspaceTaskStatus } from "@tsukaima/contracts";
import {
	codingDeployments,
	codingProposals,
	runtimeUpgrades,
	workspaceSessions,
	type TsukaimaDatabase,
} from "@tsukaima/db";
import type { AuditEntry } from "@tsukaima/sdk";
import {
	PROPOSAL_GIT_QUICK_TIMEOUT_MS,
	WorkspaceProposalError,
	hasMergeHead,
} from "./workspace-proposal-git.ts";

const SAFE_COMMIT = /^[0-9a-f]{7,64}$/u;

export interface ProposalRecoveryResult {
	readonly settledDeployed: number;
	readonly settledFailed: number;
	readonly skipped: number;
}

/**
 * Loads the newest proposal summary for each coding task in a single query.
 */
export async function latestProposalsByTaskIds(
	database: TsukaimaDatabase,
	taskIds: readonly string[],
): Promise<Map<string, WorkspaceListProposal>> {
	const result = new Map<string, WorkspaceListProposal>();
	const unique = [...new Set(taskIds.filter((id) => id.length > 0))];
	if (unique.length === 0) return result;
	const rows = await database
		.select({
			id: codingProposals.id,
			requiresRestart: codingProposals.requiresRestart,
			status: codingProposals.status,
			taskId: codingProposals.taskId,
		})
		.from(codingProposals)
		.where(inArray(codingProposals.taskId, unique))
		.orderBy(desc(codingProposals.updatedAtMs));
	for (const row of rows) {
		if (!result.has(row.taskId)) {
			result.set(row.taskId, {
				id: row.id,
				requiresRestart: row.requiresRestart === 1,
				state: row.status,
			});
		}
	}
	return result;
}

/**
 * Reconcile workspace-owned proposals left in `deploying` after a crash. Never touches rows
 * owned by `runtime_upgrades` or `coding_deployments`, and never silently resets `MERGE_HEAD`.
 */
export async function recoverWorkspaceProposals(input: {
	readonly auditRecord: (entry: AuditEntry) => Promise<void>;
	readonly coding: {
		getTask(id: string): Promise<IterationTask | null>;
		transitionProposal(id: string, toStatus: DeploymentProposalStatus): Promise<DeploymentProposal>;
		updateTask(id: string, patch: IterationTaskPatch): Promise<IterationTask>;
	};
	readonly database: TsukaimaDatabase;
	readonly gitCli: GitCli;
	readonly onStatusChanged?:
		| ((event: {
				readonly sessionId: string;
				readonly taskId: string | null;
				readonly taskStatus: WorkspaceTaskStatus | null;
		  }) => void)
		| undefined;
}): Promise<ProposalRecoveryResult> {
	const { auditRecord, coding, database, gitCli, onStatusChanged } = input;
	const rows = await database
		.select()
		.from(codingProposals)
		.where(eq(codingProposals.status, "deploying"));
	if (rows.length === 0) return { settledDeployed: 0, settledFailed: 0, skipped: 0 };

	const mergeHeadPresent = await hasMergeHead(gitCli);
	let settledDeployed = 0;
	let settledFailed = 0;
	let skipped = 0;

	for (const row of rows) {
		const [upgrade] = await database
			.select({ id: runtimeUpgrades.id })
			.from(runtimeUpgrades)
			.where(eq(runtimeUpgrades.taskId, row.taskId))
			.limit(1);
		if (upgrade !== undefined) {
			skipped += 1;
			continue;
		}
		const [deployment] = await database
			.select({ id: codingDeployments.id })
			.from(codingDeployments)
			.where(eq(codingDeployments.proposalId, row.id))
			.limit(1);
		if (deployment !== undefined) {
			skipped += 1;
			continue;
		}

		const ancestor =
			SAFE_COMMIT.test(row.sourceRevision) &&
			(
				await gitCli.exec(["merge-base", "--is-ancestor", row.sourceRevision, "HEAD"], {
					timeoutMs: PROPOSAL_GIT_QUICK_TIMEOUT_MS,
				})
			).exitCode === 0;
		const task = await coding.getTask(row.taskId);
		const [ws] = await database
			.select({ id: workspaceSessions.id, workspaceKind: workspaceSessions.workspaceKind })
			.from(workspaceSessions)
			.where(eq(workspaceSessions.taskId, row.taskId))
			.limit(1);
		const sessionId = ws?.workspaceKind === "coding" ? ws.id : null;

		if (ancestor) {
			try {
				await coding.transitionProposal(row.id, "deployed");
				settledDeployed += 1;
			} catch {
				skipped += 1;
				continue;
			}
			if (task !== null) {
				await coding
					.updateTask(task.id, {
						status: "completed",
						timeline: [
							...task.timeline,
							{
								atMs: Date.now(),
								detail: `recovered ${row.id} as deployed`,
								outcome: "success",
								tool: "workspace.proposal.recover",
							},
						],
					})
					.catch(() => undefined);
			}
			if (sessionId !== null) {
				onStatusChanged?.({ sessionId, taskId: row.taskId, taskStatus: "completed" });
			}
			await auditRecord({
				action: "workspace.proposal.recover",
				actorKind: "system",
				payload: {
					hasMergeHead: mergeHeadPresent,
					proposalId: row.id,
					settlement: "deployed",
					sourceRevision: row.sourceRevision,
					taskId: row.taskId,
				},
				result: "ok",
				targetId: row.id,
				targetKind: "coding-proposal",
			});
		} else {
			const reason = mergeHeadPresent
				? "merge was interrupted with leftover MERGE_HEAD; inspect the checkout before retrying"
				: "merge was interrupted before landing in HEAD";
			try {
				await coding.transitionProposal(row.id, "failed");
				settledFailed += 1;
			} catch {
				skipped += 1;
				continue;
			}
			if (task !== null) {
				await coding
					.updateTask(task.id, {
						status: "in_progress",
						timeline: [
							...task.timeline,
							{
								atMs: Date.now(),
								detail: `${row.id}: ${reason}`,
								outcome: "failure",
								tool: "workspace.proposal.recover",
							},
						],
					})
					.catch(() => undefined);
			}
			if (sessionId !== null) {
				onStatusChanged?.({ sessionId, taskId: row.taskId, taskStatus: "in_progress" });
			}
			await auditRecord({
				action: "workspace.proposal.recover",
				actorKind: "system",
				payload: {
					hasMergeHead: mergeHeadPresent,
					proposalId: row.id,
					settlement: "failed",
					sourceRevision: row.sourceRevision,
					taskId: row.taskId,
				},
				reason,
				result: "failed",
				targetId: row.id,
				targetKind: "coding-proposal",
			});
		}
	}
	return { settledDeployed, settledFailed, skipped };
}

export async function supersedeOlderProposals(input: {
	readonly auditRecord: (entry: AuditEntry) => Promise<void>;
	readonly coding: {
		listApprovals(options?: { readonly taskId?: string }): Promise<readonly ApprovalRequest[]>;
		reject(id: string, resolvedBy: string, note?: string): Promise<ApprovalRequest>;
		transitionProposal(id: string, toStatus: DeploymentProposalStatus): Promise<DeploymentProposal>;
	};
	readonly newProposalId: string;
	readonly older: readonly DeploymentProposal[];
	readonly requestedBy: string;
	readonly sessionId: string;
	readonly taskId: string;
}): Promise<void> {
	if (input.older.length === 0) return;
	const approvals = await input.coding.listApprovals({ taskId: input.taskId });
	for (const candidate of input.older) {
		await input.coding.transitionProposal(candidate.id, "cancelled");
		for (const req of approvals) {
			if (req.status === "pending" && req.proposalId === candidate.id) {
				await input.coding.reject(
					req.id,
					input.requestedBy,
					`Superseded by proposal ${input.newProposalId}`,
				);
			}
		}
		await input.auditRecord({
			action: "workspace.proposal.supersede",
			actorId: input.requestedBy,
			actorKind: "user",
			payload: {
				newProposalId: input.newProposalId,
				sessionId: input.sessionId,
				supersededProposalId: candidate.id,
				taskId: input.taskId,
			},
			result: "ok",
			targetId: candidate.id,
			targetKind: "coding-proposal",
		});
	}
}

export async function resolveProposalApprovals(input: {
	readonly coding: {
		approve(id: string, resolvedBy: string, note?: string): Promise<ApprovalRequest>;
		listApprovals(options?: { readonly taskId?: string }): Promise<readonly ApprovalRequest[]>;
		reject(id: string, resolvedBy: string, note?: string): Promise<ApprovalRequest>;
	};
	readonly decision: "approve" | "reject";
	readonly note?: string | undefined;
	readonly proposalId: string;
	readonly requestedBy: string;
	readonly taskId: string;
}): Promise<void> {
	const approvals = (await input.coding.listApprovals({ taskId: input.taskId })).filter(
		(req) => req.proposalId === input.proposalId,
	);
	if (approvals.length === 0) return;
	const pending = approvals.filter((req) => req.status === "pending");
	if (input.decision === "approve") {
		if (pending.length === 0) {
			const expired = approvals.some((req) => req.status === "expired");
			throw new WorkspaceProposalError(
				"CONFLICT",
				expired ? "approval_expired" : "approval_not_pending",
				expired
					? "The approval request for this proposal has expired"
					: "The approval request for this proposal is no longer pending",
			);
		}
		for (const req of pending) {
			try {
				await input.coding.approve(req.id, input.requestedBy, input.note);
			} catch (error) {
				if (error instanceof ApprovalError) {
					throw new WorkspaceProposalError("CONFLICT", "approval_not_pending", error.message);
				}
				throw error;
			}
		}
		return;
	}
	for (const req of pending) {
		try {
			await input.coding.reject(req.id, input.requestedBy, input.note);
		} catch (error) {
			if (error instanceof ApprovalError) {
				throw new WorkspaceProposalError("CONFLICT", "approval_not_pending", error.message);
			}
			throw error;
		}
	}
}
