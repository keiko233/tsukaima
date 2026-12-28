import { eq } from "drizzle-orm";
import type {
	ApprovalRequest,
	ApprovalRequestInput,
	DeploymentProposal,
	DeploymentProposalInput,
	DeploymentProposalStatus,
	GitCli,
	IterationTask,
	IterationTaskPatch,
} from "@tsukaima/coding";
import type { WorkspaceTaskStatus } from "@tsukaima/contracts";
import { codingTasks, workspaceSessions, type TsukaimaDatabase } from "@tsukaima/db";
import type { AuditEntry } from "@tsukaima/sdk";
import type { Logger } from "../logging.ts";
import type { GitIdentity } from "./git-identity.ts";
import {
	hasWorktreeMergeHead,
	isCommitAncestor,
	mergeLiveBaseIntoWorktree,
	resolveSharedBaseCommit,
	rollbackPreApprovalSubmit,
	updateRecordedBaseRef,
} from "./workspace-proposal-base.ts";
import {
	commitValidatedWorktreeChanges,
	listWorktreeChanges,
	validatePendingWorktreePaths,
} from "./workspace-proposal-commit.ts";
import {
	WorkspaceProposalError,
	assertCleanLiveCheckout,
	deriveProposalEvidence,
	listCommittedChangedFiles,
	readWorktreeHead,
	resolveHardenedGitArgs,
	resolveProposalAllowlist,
} from "./workspace-proposal-git.ts";
import { supersedeOlderProposals } from "./workspace-proposal-recovery.ts";

const APPROVAL_TTL_MS = 7 * 24 * 60 * 60 * 1_000;
const SAFE_COMMIT = /^[0-9a-f]{7,64}$/u;

export interface SubmitProposalExecutionInput {
	readonly assertNotUpgradeOwned: (taskId: string) => Promise<void>;
	readonly auditRecord: (entry: AuditEntry) => Promise<void>;
	readonly coding: {
		create(input: ApprovalRequestInput): Promise<ApprovalRequest>;
		createProposal(input: DeploymentProposalInput): Promise<DeploymentProposal>;
		getTask(id: string): Promise<IterationTask | null>;
		listApprovals(options?: { readonly taskId?: string }): Promise<readonly ApprovalRequest[]>;
		listProposals(taskId?: string): Promise<readonly DeploymentProposal[]>;
		reject(id: string, resolvedBy: string, note?: string): Promise<ApprovalRequest>;
		transitionProposal(id: string, toStatus: DeploymentProposalStatus): Promise<DeploymentProposal>;
		updateTask(id: string, patch: IterationTaskPatch): Promise<IterationTask>;
	};
	readonly database: TsukaimaDatabase;
	readonly gitCli: GitCli;
	readonly isRunning?: ((sessionId: string) => boolean) | undefined;
	readonly logger: Logger;
	readonly motivation?: string | undefined;
	readonly onStatusChanged?:
		| ((event: {
				readonly sessionId: string;
				readonly taskId: string | null;
				readonly taskStatus: WorkspaceTaskStatus | null;
		  }) => void)
		| undefined;
	readonly repositoryRoot: string;
	readonly requestedBy: string;
	readonly resolveGitIdentity: () => Promise<GitIdentity>;
	readonly riskAssessment?: string | undefined;
	readonly rollbackNotes?: string | undefined;
	readonly sessionId: string;
	readonly title?: string | undefined;
}

export async function executeProposalSubmit(input: SubmitProposalExecutionInput): Promise<{
	readonly baseUpdate?: { readonly from: string; readonly to: string };
	readonly proposal: DeploymentProposal;
}> {
	const { coding, database, gitCli, logger, repositoryRoot, requestedBy, sessionId } = input;
	const [row] = await database
		.select({ task: codingTasks, workspace: workspaceSessions })
		.from(workspaceSessions)
		.leftJoin(codingTasks, eq(codingTasks.id, workspaceSessions.taskId))
		.where(eq(workspaceSessions.id, sessionId))
		.limit(1);
	if (row === undefined) {
		throw new WorkspaceProposalError("NOT_FOUND", "workspace_not_found", "Workspace not found");
	}
	if (row.workspace.workspaceKind !== "coding") {
		throw new WorkspaceProposalError(
			"BAD_REQUEST",
			"workspace_not_coding",
			"Only coding workspaces support proposals",
		);
	}
	if (row.task === null) {
		throw new WorkspaceProposalError(
			"CONFLICT",
			"workspace_task_missing",
			"Workspace has no started coding task",
		);
	}
	if (input.isRunning?.(sessionId) === true) {
		throw new WorkspaceProposalError(
			"CONFLICT",
			"workspace_running",
			"Stop or wait for the workspace run to finish before submitting a proposal",
		);
	}
	await input.assertNotUpgradeOwned(row.task.id);
	const worktreePath = row.task.worktreePath;
	if (worktreePath === null || worktreePath.length === 0) {
		throw new WorkspaceProposalError(
			"CONFLICT",
			"worktree_missing",
			"Workspace has no git worktree",
		);
	}

	// Every check that does not need a commit or merge runs first.
	const live = await assertCleanLiveCheckout(gitCli);
	const originalHead = await readWorktreeHead(gitCli, worktreePath);
	const hardenedArgs = await resolveHardenedGitArgs(gitCli, worktreePath);
	if (await hasWorktreeMergeHead(gitCli, worktreePath, hardenedArgs)) {
		throw new WorkspaceProposalError(
			"CONFLICT",
			"merge_head_present",
			"Workspace worktree has an unfinished merge (MERGE_HEAD present)",
		);
	}
	const task = await coding.getTask(row.task.id);
	if (task === null) {
		throw new WorkspaceProposalError(
			"NOT_FOUND",
			"workspace_task_missing",
			"Coding task not found",
		);
	}
	const effectiveAllowlist = resolveProposalAllowlist(task.constraints.pathAllowlist);
	const isLiveAncestor = await isCommitAncestor(
		gitCli,
		worktreePath,
		hardenedArgs,
		live.head,
		originalHead,
	);
	const baseMoved = !isLiveAncestor;
	const sharedBaseCommit = await resolveSharedBaseCommit({
		gitCli,
		hardenedArgs,
		liveHead: live.head,
		worktreeHead: originalHead,
		worktreePath,
	});
	const oldBaseCommit = SAFE_COMMIT.test(task.baseRef) ? task.baseRef : sharedBaseCommit;
	const baseRefStale = baseMoved || (SAFE_COMMIT.test(task.baseRef) && task.baseRef !== live.head);
	const pendingEntries = await listWorktreeChanges({
		gitCli,
		hardenedArgs,
		repositoryRoot,
		worktreePath,
	});

	let validatedPaths: readonly string[] = [];
	if (pendingEntries.length > 0) {
		const committedFiles = await listCommittedChangedFiles({
			baseCommit: sharedBaseCommit,
			gitCli,
			hardenedArgs,
			worktreeHead: originalHead,
			worktreePath,
		});
		validatedPaths = await validatePendingWorktreePaths({
			allowlist: effectiveAllowlist,
			baseCommit: sharedBaseCommit,
			committedChangedFiles: committedFiles,
			entries: pendingEntries,
			gitCli,
			hardenedArgs,
			worktreeHead: originalHead,
			worktreePath,
		});
	}
	const identity =
		pendingEntries.length > 0 || baseMoved ? await input.resolveGitIdentity() : undefined;

	const titleBase =
		input.title?.trim() ||
		row.workspace.goal?.trim().split("\n")[0]?.slice(0, 120) ||
		"Workspace proposal";
	const commitResult = await commitValidatedWorktreeChanges({
		commitMessage: `proposal(workspace): ${titleBase}`,
		gitCli,
		hardenedArgs,
		identity,
		paths: validatedPaths,
		preCommitHead: originalHead,
		worktreePath,
	});

	const preMergeHead = commitResult.createdCommit ?? originalHead;
	const mergeResult = baseMoved
		? await mergeLiveBaseIntoWorktree({
				createdCommit: commitResult.createdCommit,
				gitCli,
				hardenedArgs,
				identity: identity!,
				liveHead: live.head,
				logger,
				originalHead,
				preMergeHead,
				sessionId,
				worktreePath,
			})
		: { baseMergeApplied: false, finalHead: preMergeHead, preMergeHead };

	const worktreeHead = mergeResult.finalHead;
	const baseCommit = live.head;
	const previousTaskBaseRef = task.baseRef;
	const previousWorkspaceBaseRef = row.workspace.baseRef;
	let createdProposalId: string | null = null;
	let baseUpdated = false;
	let pending: DeploymentProposal;
	let toSupersede: DeploymentProposal[];
	let evidenceDiffChecksum: string;
	let changedFilesCount: number;

	try {
		const evidence = await deriveProposalEvidence({
			allowlist: task.constraints.pathAllowlist,
			baseCommit,
			gitCli,
			hardenedArgs,
			repositoryRoot,
			worktreeHead,
			worktreePath,
		});
		evidenceDiffChecksum = evidence.diffChecksum;
		changedFilesCount = evidence.changedFiles.length;

		const existing = await coding.listProposals(task.id);
		toSupersede = [];
		for (const candidate of existing) {
			if (candidate.status !== "pending_approval" && candidate.status !== "approved") continue;
			if (
				!baseMoved &&
				candidate.sourceRevision === worktreeHead &&
				candidate.diffChecksum === evidence.diffChecksum &&
				candidate.evidence?.snapshotChecksum === evidence.snapshotChecksum
			) {
				throw new WorkspaceProposalError(
					"CONFLICT",
					candidate.status === "pending_approval"
						? "proposal_already_pending"
						: "proposal_already_approved",
					candidate.status === "pending_approval"
						? "An identical proposal is already pending approval"
						: "An identical proposal is already approved",
				);
			}
			toSupersede.push(candidate);
		}

		const title =
			input.title?.trim() ||
			row.workspace.goal?.trim().split("\n")[0]?.slice(0, 120) ||
			`Workspace proposal ${worktreeHead.slice(0, 8)}`;
		const created = await coding.createProposal({
			changedFiles: evidence.changedFiles,
			diff: evidence.diff,
			diffChecksum: evidence.diffChecksum,
			evidence: {
				baseCommit,
				diffChecksum: evidence.diffChecksum,
				items: [],
				snapshotChecksum: evidence.snapshotChecksum,
			},
			envChanges: [],
			motivation:
				input.motivation?.trim() ||
				row.workspace.goal?.trim() ||
				`Merge worktree commit ${worktreeHead.slice(0, 12)} into ${live.branch}.`,
			requiresRestart: evidence.requiresRestart,
			riskAssessment:
				input.riskAssessment?.trim() ||
				"Submitted by administrator from a verified clean worktree snapshot.",
			rollbackNotes:
				input.rollbackNotes?.trim() ||
				`Before merge, leave the repository at ${live.head.slice(0, 12)}. After merge, revert the merge commit.`,
			sourceRevision: worktreeHead,
			taskId: task.id,
			title,
		});
		createdProposalId = created.id;
		pending = await coding.transitionProposal(created.id, "pending_approval");
		if (baseRefStale) {
			updateRecordedBaseRef(database, {
				sessionId,
				taskBaseRef: baseCommit,
				taskId: task.id,
				workspaceBaseRef: baseCommit,
			});
			baseUpdated = true;
		}
		await coding.create({
			action: "proposal.review",
			expiresAtMs: Date.now() + APPROVAL_TTL_MS,
			proposalId: pending.id,
			requestedBy,
			taskId: task.id,
		});
	} catch (error) {
		await rollbackPreApprovalSubmit({
			baseMergeApplied: mergeResult.baseMergeApplied,
			baseUpdated,
			cancelProposal: async (proposalId) => {
				await coding.transitionProposal(proposalId, "cancelled");
			},
			createdCommit: commitResult.createdCommit,
			createdProposalId,
			database,
			finalHead: mergeResult.finalHead,
			gitCli,
			hardenedArgs,
			logger,
			originalHead,
			preMergeHead: mergeResult.preMergeHead,
			previousTaskBaseRef,
			previousWorkspaceBaseRef,
			sessionId,
			taskId: task.id,
			worktreePath,
		});
		throw error;
	}

	const baseUpdate = baseUpdated ? { from: oldBaseCommit, to: baseCommit } : undefined;
	// After the approval request exists: keep commit, merge, base, and proposal; log failures.
	try {
		await supersedeOlderProposals({
			auditRecord: input.auditRecord,
			coding,
			newProposalId: pending.id,
			older: toSupersede,
			requestedBy,
			sessionId,
			taskId: task.id,
		});
		await coding.updateTask(task.id, {
			status: "awaiting_approval",
			timeline: [
				...task.timeline,
				{
					atMs: Date.now(),
					detail: pending.id,
					outcome: "success",
					tool: "workspace.proposal.submit",
				},
			],
		});
		input.onStatusChanged?.({
			sessionId,
			taskId: task.id,
			taskStatus: "awaiting_approval",
		});
		await input.auditRecord({
			action: "workspace.proposal.submit",
			actorId: requestedBy,
			actorKind: "user",
			payload: {
				...(baseUpdate === undefined
					? {}
					: { baseUpdatedFrom: baseUpdate.from, baseUpdatedTo: baseUpdate.to }),
				changedFiles: changedFilesCount,
				committedFileCount: commitResult.committedFileCount,
				...(commitResult.createdCommit === null
					? {}
					: { createdCommit: commitResult.createdCommit }),
				diffChecksum: evidenceDiffChecksum,
				proposalId: pending.id,
				requiresRestart: pending.requiresRestart,
				sessionId,
				sourceRevision: worktreeHead,
				supersededCount: toSupersede.length,
				taskId: task.id,
			},
			result: "ok",
			targetId: pending.id,
			targetKind: "coding-proposal",
		});
	} catch (error) {
		logger.error(
			"post-approval proposal submission bookkeeping failed; commit and proposal preserved",
			{
				createdCommit: commitResult.createdCommit,
				error: error instanceof Error ? error.message : String(error),
				proposalId: pending.id,
				sessionId,
				taskId: task.id,
			},
		);
	}
	return { ...(baseUpdate === undefined ? {} : { baseUpdate }), proposal: pending };
}
