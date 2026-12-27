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
import { gitIdentityArgs, readGitIdentity } from "./git-identity.ts";
import { RepositoryLock, type RepositoryLockPort } from "./repository-lock.ts";
import {
	PROPOSAL_GIT_QUICK_TIMEOUT_MS,
	PROPOSAL_GIT_TIMEOUT_MS,
	WorkspaceProposalError,
	assertCleanLiveCheckout,
	assertCleanWorktree,
	deriveProposalEvidence,
	readWorktreeHead,
	resolveAndVerifyBase,
	verifyProposalAgainstWorktree,
	type WorkspaceProposalReasonCode,
} from "./workspace-proposal-git.ts";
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

			await assertCleanWorktree(this.#gitCli, worktreePath);
			const live = await assertCleanLiveCheckout(this.#gitCli);
			const worktreeHead = await readWorktreeHead(this.#gitCli, worktreePath);
			const baseCommit = await resolveAndVerifyBase(
				this.#gitCli,
				row.task.baseRef,
				live.head,
				worktreeHead,
			);
			const task = await this.#coding.getTask(row.task.id);
			if (task === null) {
				throw new WorkspaceProposalError(
					"NOT_FOUND",
					"workspace_task_missing",
					"Coding task not found",
				);
			}
			const evidence = await deriveProposalEvidence({
				allowlist: task.constraints.pathAllowlist,
				baseCommit,
				gitCli: this.#gitCli,
				repositoryRoot: this.#repositoryRoot,
				worktreeHead,
				worktreePath,
			});

			const existing = await this.#coding.listProposals(task.id);
			const toSupersede: DeploymentProposal[] = [];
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
			const pending = await this.#coding.transitionProposal(created.id, "pending_approval");
			await this.#coding.create({
				action: "proposal.review",
				expiresAtMs: Date.now() + APPROVAL_TTL_MS,
				proposalId: pending.id,
				requestedBy,
				taskId: task.id,
			});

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
					changedFiles: evidence.changedFiles.length,
					diffChecksum: evidence.diffChecksum,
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
			return toProposalRecord(pending, input.sessionId);
		});
	}

	async review(input: {
		readonly decision: "approve" | "reject";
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
			const live = await assertCleanLiveCheckout(this.#gitCli);
			await resolveAndVerifyBase(this.#gitCli, task.baseRef, live.head, proposal.sourceRevision);
			await verifyProposalAgainstWorktree({
				gitCli: this.#gitCli,
				proposal,
				repositoryRoot: this.#repositoryRoot,
				task,
			});

			let claimed: DeploymentProposal;
			try {
				claimed = await this.#coding.transitionProposal(proposal.id, "deploying");
			} catch (error) {
				if (error instanceof ProposalError) {
					throw new WorkspaceProposalError("CONFLICT", "proposal_not_approved", error.message);
				}
				throw error;
			}

			// ── Phase A: before HEAD moves. Failures abort and mark `failed`. ──────────
			let mergedCommit: string;
			try {
				const identityArgs = gitIdentityArgs(await readGitIdentity(this.#db()));
				const mergeResult = await this.#gitCli.exec(
					[
						...identityArgs,
						"merge",
						"--no-ff",
						"--no-edit",
						"-m",
						`merge(workspace): ${proposal.title}`,
						proposal.sourceRevision,
					],
					{ timeoutMs: PROPOSAL_GIT_TIMEOUT_MS },
				);
				if (mergeResult.exitCode !== 0) {
					const abort = await this.#gitCli.exec(["merge", "--abort"], {
						timeoutMs: PROPOSAL_GIT_QUICK_TIMEOUT_MS,
					});
					const statusAfter = await this.#gitCli.exec(["status", "--porcelain"], {
						timeoutMs: PROPOSAL_GIT_QUICK_TIMEOUT_MS,
					});
					const dirtyNote =
						abort.exitCode !== 0 || statusAfter.stdout.trim().length > 0
							? " (merge abort incomplete; inspect checkout)"
							: "";
					throw new WorkspaceProposalError(
						"CONFLICT",
						"merge_failed",
						`${mergeResult.stderr.trim() || "Local merge failed"}${dirtyNote}`,
					);
				}
				const mergedHeadRes = await this.#gitCli.exec(["rev-parse", "HEAD"], {
					timeoutMs: PROPOSAL_GIT_QUICK_TIMEOUT_MS,
				});
				mergedCommit = mergedHeadRes.stdout.trim();
				const ancestorCheck = await this.#gitCli.exec(
					["merge-base", "--is-ancestor", proposal.sourceRevision, mergedCommit],
					{ timeoutMs: PROPOSAL_GIT_QUICK_TIMEOUT_MS },
				);
				if (ancestorCheck.exitCode !== 0) {
					throw new WorkspaceProposalError(
						"CONFLICT",
						"merge_failed",
						"Merged HEAD does not contain the approved proposal revision",
					);
				}
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				if (await this.#landed(proposal.sourceRevision)) {
					// The merge commit exists and only reading it back failed: recover() settles the claim.
					this.#logger.error("merge landed but could not be verified; recover() will settle it", {
						error: message,
						proposalId: claimed.id,
					});
					throw error;
				}
				await this.#coding.transitionProposal(claimed.id, "failed").catch(() => undefined);
				await this.#auditRecord({
					action: "workspace.proposal.merge",
					actorId: requestedBy,
					actorKind: "user",
					payload: { proposalId: claimed.id, sessionId, taskId: task.id },
					reason: message,
					result: "failed",
					targetId: claimed.id,
					targetKind: "coding-proposal",
				});
				throw error;
			}

			// ── Phase B: HEAD has moved. Never mark `failed`; log errors for recover(). ─
			let finalProposal: DeploymentProposal = claimed;
			try {
				finalProposal = await this.#coding.transitionProposal(claimed.id, "deployed");
			} catch (error) {
				this.#logger.error(
					"post-merge proposal transition to deployed failed; recover() will retry",
					{
						error: error instanceof Error ? error.message : String(error),
						mergedCommit,
						proposalId: claimed.id,
					},
				);
			}
			try {
				await this.#coding.updateTask(task.id, {
					status: "completed",
					timeline: [
						...task.timeline,
						{
							atMs: Date.now(),
							detail: `${mergedCommit} (${finalProposal.id})`,
							outcome: "success",
							tool: "workspace.proposal.merge",
						},
					],
				});
				if (sessionId !== null) {
					this.#onStatusChanged?.({ sessionId, taskId: task.id, taskStatus: "completed" });
				}
			} catch (error) {
				this.#logger.error("post-merge task bookkeeping failed; recover() will retry if needed", {
					error: error instanceof Error ? error.message : String(error),
					mergedCommit,
					proposalId: finalProposal.id,
					taskId: task.id,
				});
			}
			await this.#auditRecord({
				action: "workspace.proposal.merge",
				actorId: requestedBy,
				actorKind: "user",
				payload: {
					baseBranch: live.branch,
					changedFiles: proposal.changedFiles.length,
					mergedCommit,
					proposalId: finalProposal.id,
					requiresRestart: finalProposal.requiresRestart,
					sessionId,
					sourceRevision: proposal.sourceRevision,
					taskId: task.id,
				},
				result: "ok",
				targetId: finalProposal.id,
				targetKind: "coding-proposal",
			});
			return {
				baseBranch: live.branch,
				mergedCommit,
				proposal: toProposalRecord(finalProposal, sessionId),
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

	async #landed(sourceRevision: string): Promise<boolean> {
		try {
			const check = await this.#gitCli.exec(
				["merge-base", "--is-ancestor", sourceRevision, "HEAD"],
				{ timeoutMs: PROPOSAL_GIT_QUICK_TIMEOUT_MS },
			);
			return check.exitCode === 0;
		} catch {
			return false;
		}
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
