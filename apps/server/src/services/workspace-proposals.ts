import { eq } from "drizzle-orm";
import {
	GitCli,
	ProposalError,
	type ApprovalRequest,
	type ApprovalRequestInput,
	type DeploymentProposal,
	type DeploymentProposalInput,
	type DeploymentProposalStatus,
	type IterationTask,
	type IterationTaskPatch,
} from "@tsukaima/coding";
import type {
	WorkspaceProposalMergeOutput,
	WorkspaceProposalRecord,
	WorkspaceTaskStatus,
} from "@tsukaima/contracts";
import {
	codingTasks,
	runtimeUpgrades,
	workspaceSessions,
	type TsukaimaDatabase,
} from "@tsukaima/db";
import type { AuditEntry } from "@tsukaima/sdk";
import type { Logger } from "../logging.ts";
import { readGitIdentity, type GitIdentity } from "./git-identity.ts";
import { RepositoryLock, type RepositoryLockPort } from "./repository-lock.ts";
import {
	commitValidatedWorktreeChanges,
	listWorktreeChanges,
	undoWorktreeCommit,
	validatePendingWorktreePaths,
} from "./workspace-proposal-commit.ts";
import {
	WorkspaceProposalError,
	assertCleanLiveCheckout,
	assertExpectedProposalIdentity,
	deriveProposalEvidence,
	listCommittedChangedFiles,
	readWorktreeHead,
	resolveAndVerifyBase,
	resolveHardenedGitArgs,
	resolveProposalAllowlist,
	verifyProposalAgainstWorktree,
	type WorkspaceProposalReasonCode,
} from "./workspace-proposal-git.ts";
import { executeProposalMerge } from "./workspace-proposal-merge.ts";
import {
	latestProposalsByTaskIds,
	recoverWorkspaceProposals,
	resolveProposalApprovals,
	supersedeOlderProposals,
	type ProposalRecoveryResult,
} from "./workspace-proposal-recovery.ts";

export {
	WorkspaceProposalError,
	latestProposalsByTaskIds,
	type ProposalRecoveryResult,
	type WorkspaceProposalReasonCode,
};

const APPROVAL_TTL_MS = 7 * 24 * 60 * 60 * 1_000;

export interface WorkspaceProposalStorePort {
	approve(id: string, resolvedBy: string, note?: string): Promise<ApprovalRequest>;
	create(input: ApprovalRequestInput): Promise<ApprovalRequest>;
	createProposal(input: DeploymentProposalInput): Promise<DeploymentProposal>;
	getProposal(id: string): Promise<DeploymentProposal | null>;
	getTask(id: string): Promise<IterationTask | null>;
	listApprovals(options?: { readonly taskId?: string }): Promise<readonly ApprovalRequest[]>;
	listProposals(taskId?: string): Promise<readonly DeploymentProposal[]>;
	reject(id: string, resolvedBy: string, note?: string): Promise<ApprovalRequest>;
	transitionProposal(id: string, toStatus: DeploymentProposalStatus): Promise<DeploymentProposal>;
	updateTask(id: string, patch: IterationTaskPatch): Promise<IterationTask>;
}

export interface WorkspaceProposalServiceOptions {
	readonly audit?: (entry: AuditEntry) => Promise<void> | void;
	readonly coding: WorkspaceProposalStorePort;
	readonly database: () => TsukaimaDatabase | undefined;
	readonly gitIdentity?: () => Promise<GitIdentity | undefined> | GitIdentity | undefined;
	readonly isRunning?: (sessionId: string) => boolean;
	readonly logger: Logger;
	readonly onStatusChanged?: (event: {
		readonly sessionId: string;
		readonly taskId: string | null;
		readonly taskStatus: WorkspaceTaskStatus | null;
	}) => void;
	readonly repositoryLock?: RepositoryLockPort | undefined;
	readonly repositoryRoot: string;
}

function toProposalRecord(
	proposal: DeploymentProposal,
	sessionId: string | null,
): WorkspaceProposalRecord {
	return {
		changedFiles: [...proposal.changedFiles],
		createdAtMs: proposal.createdAtMs,
		diffChecksum: proposal.diffChecksum,
		id: proposal.id,
		requiresRestart: proposal.requiresRestart,
		sessionId,
		sourceRevision: proposal.sourceRevision,
		status: proposal.status,
		taskId: proposal.taskId,
		title: proposal.title,
		updatedAtMs: proposal.updatedAtMs,
	};
}

function hasUsableIdentity(identity: GitIdentity | undefined): identity is GitIdentity {
	return (
		identity !== undefined && identity.name.trim().length > 0 && identity.email.trim().length > 0
	);
}

/**
 * Admin-only governed proposal submission, review, local merge, and crash recovery for coding
 * workspaces. Shares `repositoryLock` with `UpgradeService`, never pushes to a remote, never
 * restarts the server, never runs dependency installs, and exposes no model tools.
 */
export class WorkspaceProposalService {
	readonly #audit: WorkspaceProposalServiceOptions["audit"];
	readonly #coding: WorkspaceProposalStorePort;
	readonly #database: WorkspaceProposalServiceOptions["database"];
	readonly #gitCli: GitCli;
	readonly #gitIdentity: WorkspaceProposalServiceOptions["gitIdentity"];
	readonly #isRunning: WorkspaceProposalServiceOptions["isRunning"];
	readonly #logger: Logger;
	readonly #onStatusChanged: WorkspaceProposalServiceOptions["onStatusChanged"];
	readonly #repositoryLock: RepositoryLockPort;
	readonly #repositoryRoot: string;

	constructor(options: WorkspaceProposalServiceOptions) {
		this.#audit = options.audit;
		this.#coding = options.coding;
		this.#database = options.database;
		this.#gitCli = new GitCli({ repositoryPath: options.repositoryRoot });
		this.#gitIdentity = options.gitIdentity;
		this.#isRunning = options.isRunning;
		this.#logger = options.logger.child("tsukaima::server::workspace-proposals");
		this.#onStatusChanged = options.onStatusChanged;
		this.#repositoryLock = options.repositoryLock ?? new RepositoryLock();
		this.#repositoryRoot = options.repositoryRoot;
	}

	#db(): TsukaimaDatabase {
		const database = this.#database();
		if (database === undefined) throw new Error("Domain database is not ready");
		return database;
	}

	async #resolveGitIdentity(): Promise<GitIdentity> {
		const identity =
			this.#gitIdentity !== undefined
				? await this.#gitIdentity()
				: await readGitIdentity(this.#db());
		if (!hasUsableIdentity(identity)) {
			throw new WorkspaceProposalError(
				"CONFLICT",
				"git_identity_missing",
				"No git commit identity is configured; configure it in Settings before submitting or merging a proposal",
			);
		}
		return identity;
	}

	async submit(input: {
		readonly motivation?: string;
		readonly requestedBy?: string;
		readonly riskAssessment?: string;
		readonly rollbackNotes?: string;
		readonly sessionId: string;
		readonly title?: string;
	}): Promise<WorkspaceProposalRecord> {
		return this.#repositoryLock.runExclusive(async () => {
			const database = this.#db();
			const requestedBy = input.requestedBy ?? "webui-admin";
			const [row] = await database
				.select({
					task: codingTasks,
					workspace: workspaceSessions,
				})
				.from(workspaceSessions)
				.leftJoin(codingTasks, eq(codingTasks.id, workspaceSessions.taskId))
				.where(eq(workspaceSessions.id, input.sessionId))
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
			if (this.#isRunning?.(input.sessionId) === true) {
				throw new WorkspaceProposalError(
					"CONFLICT",
					"workspace_running",
					"Stop or wait for the workspace run to finish before submitting a proposal",
				);
			}
			await this.#assertNotUpgradeOwned(row.task.id);
			const worktreePath = row.task.worktreePath;
			if (worktreePath === null || worktreePath.length === 0) {
				throw new WorkspaceProposalError(
					"CONFLICT",
					"worktree_missing",
					"Workspace has no git worktree",
				);
			}

			// ── Every check that does not need a commit runs first. ────────────────────
			const live = await assertCleanLiveCheckout(this.#gitCli);
			const originalHead = await readWorktreeHead(this.#gitCli, worktreePath);
			const baseCommit = await resolveAndVerifyBase(
				this.#gitCli,
				row.task.baseRef,
				live.head,
				originalHead,
			);
			const task = await this.#coding.getTask(row.task.id);
			if (task === null) {
				throw new WorkspaceProposalError(
					"NOT_FOUND",
					"workspace_task_missing",
					"Coding task not found",
				);
			}
			const effectiveAllowlist = resolveProposalAllowlist(task.constraints.pathAllowlist);
			const hardenedArgs = await resolveHardenedGitArgs(this.#gitCli, worktreePath);
			const pendingEntries = await listWorktreeChanges({
				gitCli: this.#gitCli,
				hardenedArgs,
				repositoryRoot: this.#repositoryRoot,
				worktreePath,
			});

			let validatedPaths: readonly string[] = [];
			let identity: GitIdentity | undefined;
			if (pendingEntries.length > 0) {
				const committedFiles = await listCommittedChangedFiles({
					baseCommit,
					gitCli: this.#gitCli,
					hardenedArgs,
					worktreeHead: originalHead,
					worktreePath,
				});
				validatedPaths = await validatePendingWorktreePaths({
					allowlist: effectiveAllowlist,
					baseCommit,
					committedChangedFiles: committedFiles,
					entries: pendingEntries,
					gitCli: this.#gitCli,
					hardenedArgs,
					worktreeHead: originalHead,
					worktreePath,
				});
				identity = await this.#resolveGitIdentity();
			}

			const titleBase =
				input.title?.trim() ||
				row.workspace.goal?.trim().split("\n")[0]?.slice(0, 120) ||
				"Workspace proposal";
			const commitResult = await commitValidatedWorktreeChanges({
				commitMessage: `proposal(workspace): ${titleBase}`,
				gitCli: this.#gitCli,
				hardenedArgs,
				identity,
				paths: validatedPaths,
				preCommitHead: originalHead,
				worktreePath,
			});

			const worktreeHead = commitResult.createdCommit ?? originalHead;
			let createdProposalId: string | null = null;
			let pending: DeploymentProposal;
			let toSupersede: DeploymentProposal[];
			let evidenceDiffChecksum: string;
			let changedFilesCount: number;
			try {
				const evidence = await deriveProposalEvidence({
					allowlist: task.constraints.pathAllowlist,
					baseCommit,
					gitCli: this.#gitCli,
					hardenedArgs,
					repositoryRoot: this.#repositoryRoot,
					worktreeHead,
					worktreePath,
				});
				evidenceDiffChecksum = evidence.diffChecksum;
				changedFilesCount = evidence.changedFiles.length;

				const existing = await this.#coding.listProposals(task.id);
				toSupersede = [];
				for (const candidate of existing) {
					if (candidate.status !== "pending_approval" && candidate.status !== "approved") continue;
					if (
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
				const created = await this.#coding.createProposal({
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
				pending = await this.#coding.transitionProposal(created.id, "pending_approval");
				await this.#coding.create({
					action: "proposal.review",
					expiresAtMs: Date.now() + APPROVAL_TTL_MS,
					proposalId: pending.id,
					requestedBy,
					taskId: task.id,
				});
			} catch (error) {
				// Before the approval request exists: cancel any created proposal, then undo the commit.
				if (createdProposalId !== null) {
					await this.#coding.transitionProposal(createdProposalId, "cancelled").catch((err) => {
						this.#logger.error("failed to cancel proposal after submission rollback", {
							error: err instanceof Error ? err.message : String(err),
							proposalId: createdProposalId,
							sessionId: input.sessionId,
						});
					});
				}
				if (commitResult.createdCommit !== null) {
					const undone = await undoWorktreeCommit({
						expectedHead: commitResult.createdCommit,
						gitCli: this.#gitCli,
						hardenedArgs,
						resetTo: originalHead,
						worktreePath,
					}).catch(() => false);
					if (!undone) {
						this.#logger.error("failed to undo worktree commit after proposal submission error", {
							createdCommit: commitResult.createdCommit,
							preCommitHead: originalHead,
							sessionId: input.sessionId,
						});
					}
				}
				throw error;
			}

			// After the approval request exists: keep commit and proposal, log bookkeeping failures.
			try {
				await supersedeOlderProposals({
					auditRecord: (entry) => this.#auditRecord(entry),
					coding: this.#coding,
					newProposalId: pending.id,
					older: toSupersede,
					requestedBy,
					sessionId: input.sessionId,
					taskId: task.id,
				});
				await this.#coding.updateTask(task.id, {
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
				this.#onStatusChanged?.({
					sessionId: input.sessionId,
					taskId: task.id,
					taskStatus: "awaiting_approval",
				});
				await this.#auditRecord({
					action: "workspace.proposal.submit",
					actorId: requestedBy,
					actorKind: "user",
					payload: {
						changedFiles: changedFilesCount,
						committedFileCount: commitResult.committedFileCount,
						...(commitResult.createdCommit === null
							? {}
							: { createdCommit: commitResult.createdCommit }),
						diffChecksum: evidenceDiffChecksum,
						proposalId: pending.id,
						requiresRestart: pending.requiresRestart,
						sessionId: input.sessionId,
						sourceRevision: worktreeHead,
						supersededCount: toSupersede.length,
						taskId: task.id,
					},
					result: "ok",
					targetId: pending.id,
					targetKind: "coding-proposal",
				});
			} catch (error) {
				this.#logger.error(
					"post-approval proposal submission bookkeeping failed; commit and proposal preserved",
					{
						createdCommit: commitResult.createdCommit,
						error: error instanceof Error ? error.message : String(error),
						proposalId: pending.id,
						sessionId: input.sessionId,
						taskId: task.id,
					},
				);
			}
			return toProposalRecord(pending, input.sessionId);
		});
	}

	async review(input: {
		readonly decision: "approve" | "reject";
		readonly expectedDiffChecksum?: string;
		readonly expectedSourceRevision?: string;
		readonly note?: string;
		readonly proposalId: string;
		readonly requestedBy?: string;
	}): Promise<WorkspaceProposalRecord> {
		return this.#repositoryLock.runExclusive(async () => {
			const requestedBy = input.requestedBy ?? "webui-admin";
			const proposal = await this.#coding.getProposal(input.proposalId);
			if (proposal === null) {
				throw new WorkspaceProposalError("NOT_FOUND", "proposal_not_found", "Proposal not found");
			}
			await this.#assertNotUpgradeOwned(proposal.taskId);
			if (proposal.status !== "pending_approval") {
				throw new WorkspaceProposalError(
					"CONFLICT",
					"proposal_not_pending",
					`Proposal is not pending approval (status: ${proposal.status})`,
				);
			}
			const { sessionId, task } = await this.#loadTaskAndSession(proposal.taskId);
			if (input.decision === "approve") {
				if (sessionId !== null && this.#isRunning?.(sessionId) === true) {
					throw new WorkspaceProposalError(
						"CONFLICT",
						"workspace_running",
						"Stop or wait for the workspace run to finish before approving",
					);
				}
				assertExpectedProposalIdentity(proposal, {
					expectedDiffChecksum: input.expectedDiffChecksum,
					expectedSourceRevision: input.expectedSourceRevision,
				});
				await verifyProposalAgainstWorktree({
					gitCli: this.#gitCli,
					proposal,
					repositoryRoot: this.#repositoryRoot,
					task,
				});
			}

			// Resolve the approval request BEFORE transitioning the proposal; never swallow errors.
			await resolveProposalApprovals({
				coding: this.#coding,
				decision: input.decision,
				note: input.note,
				proposalId: proposal.id,
				requestedBy,
				taskId: task.id,
			});

			const nextStatus = input.decision === "approve" ? "approved" : "rejected";
			let transitioned: DeploymentProposal;
			try {
				transitioned = await this.#coding.transitionProposal(proposal.id, nextStatus);
			} catch (error) {
				if (error instanceof ProposalError) {
					throw new WorkspaceProposalError("CONFLICT", "proposal_not_pending", error.message);
				}
				throw error;
			}
			const nextTaskStatus: WorkspaceTaskStatus =
				input.decision === "approve" ? "approved" : "in_progress";
			await this.#coding.updateTask(task.id, {
				status: nextTaskStatus,
				timeline: [
					...task.timeline,
					{
						atMs: Date.now(),
						detail: `${proposal.id}:${input.decision}`,
						outcome: input.decision === "approve" ? "success" : "failure",
						tool: "workspace.proposal.review",
					},
				],
			});
			if (sessionId !== null) {
				this.#onStatusChanged?.({ sessionId, taskId: task.id, taskStatus: nextTaskStatus });
			}
			await this.#auditRecord({
				action: "workspace.proposal.review",
				actorId: requestedBy,
				actorKind: "user",
				payload: {
					decision: input.decision,
					...(input.note === undefined ? {} : { note: input.note }),
					proposalId: proposal.id,
					requiresRestart: transitioned.requiresRestart,
					sessionId,
					taskId: task.id,
				},
				result: "ok",
				targetId: proposal.id,
				targetKind: "coding-proposal",
			});
			return toProposalRecord(transitioned, sessionId);
		});
	}

	async merge(input: {
		readonly expectedDiffChecksum?: string;
		readonly expectedSourceRevision?: string;
		readonly proposalId: string;
		readonly requestedBy?: string;
	}): Promise<WorkspaceProposalMergeOutput> {
		return this.#repositoryLock.runExclusive(async () => {
			const requestedBy = input.requestedBy ?? "webui-admin";
			const proposal = await this.#coding.getProposal(input.proposalId);
			if (proposal === null) {
				throw new WorkspaceProposalError("NOT_FOUND", "proposal_not_found", "Proposal not found");
			}
			await this.#assertNotUpgradeOwned(proposal.taskId);
			if (proposal.status !== "approved") {
				throw new WorkspaceProposalError(
					"CONFLICT",
					"proposal_not_approved",
					`Proposal must be approved before merging (status: ${proposal.status})`,
				);
			}
			const { sessionId, task } = await this.#loadTaskAndSession(proposal.taskId);
			if (sessionId !== null && this.#isRunning?.(sessionId) === true) {
				throw new WorkspaceProposalError(
					"CONFLICT",
					"workspace_running",
					"Stop or wait for the workspace run to finish before merging",
				);
			}
			assertExpectedProposalIdentity(proposal, {
				expectedDiffChecksum: input.expectedDiffChecksum,
				expectedSourceRevision: input.expectedSourceRevision,
			});
			const live = await assertCleanLiveCheckout(this.#gitCli);
			await resolveAndVerifyBase(this.#gitCli, task.baseRef, live.head, proposal.sourceRevision);
			await verifyProposalAgainstWorktree({
				gitCli: this.#gitCli,
				proposal,
				repositoryRoot: this.#repositoryRoot,
				task,
			});
			const identity = await this.#resolveGitIdentity();
			const result = await executeProposalMerge({
				auditRecord: (entry) => this.#auditRecord(entry),
				baseBranch: live.branch,
				coding: this.#coding,
				gitCli: this.#gitCli,
				identity,
				logger: this.#logger,
				onStatusChanged: this.#onStatusChanged,
				proposal,
				requestedBy,
				sessionId,
				task,
			});
			return {
				baseBranch: live.branch,
				mergedCommit: result.mergedCommit,
				proposal: toProposalRecord(result.proposal, sessionId),
			};
		});
	}

	/**
	 * Reconcile workspace-owned proposals left in `deploying` after a crash. Never touches rows
	 * owned by `runtime_upgrades` or `coding_deployments`, and never silently resets `MERGE_HEAD`.
	 */
	async recover(): Promise<ProposalRecoveryResult> {
		return this.#repositoryLock.runExclusive(() =>
			recoverWorkspaceProposals({
				auditRecord: (entry) => this.#auditRecord(entry),
				coding: this.#coding,
				database: this.#db(),
				gitCli: this.#gitCli,
				onStatusChanged: this.#onStatusChanged,
			}),
		);
	}

	async #loadTaskAndSession(
		taskId: string,
	): Promise<{ readonly sessionId: string | null; readonly task: IterationTask }> {
		const { sessionId, task } = await this.#loadTaskAndSessionOptional(taskId);
		if (task === null) {
			throw new WorkspaceProposalError("NOT_FOUND", "workspace_task_missing", "Task not found");
		}
		return { sessionId, task };
	}

	async #loadTaskAndSessionOptional(
		taskId: string,
	): Promise<{ readonly sessionId: string | null; readonly task: IterationTask | null }> {
		const task = await this.#coding.getTask(taskId);
		const [ws] = await this.#db()
			.select({ id: workspaceSessions.id, workspaceKind: workspaceSessions.workspaceKind })
			.from(workspaceSessions)
			.where(eq(workspaceSessions.taskId, taskId))
			.limit(1);
		if (ws !== undefined && ws.workspaceKind !== "coding") {
			throw new WorkspaceProposalError(
				"BAD_REQUEST",
				"workspace_not_coding",
				"Only coding workspaces support proposals",
			);
		}
		return { sessionId: ws?.id ?? null, task };
	}

	async #assertNotUpgradeOwned(taskId: string): Promise<void> {
		const [upgrade] = await this.#db()
			.select({ id: runtimeUpgrades.id })
			.from(runtimeUpgrades)
			.where(eq(runtimeUpgrades.taskId, taskId))
			.limit(1);
		if (upgrade !== undefined) {
			throw new WorkspaceProposalError(
				"CONFLICT",
				"upgrade_owned_proposal",
				"This proposal belongs to an active upgrade; finalize it from Settings instead",
			);
		}
	}

	async #auditRecord(entry: AuditEntry): Promise<void> {
		try {
			await this.#audit?.(entry);
		} catch (error) {
			this.#logger.warn("workspace proposal audit failed", {
				error: error instanceof Error ? error.message : String(error),
			});
		}
	}
}
