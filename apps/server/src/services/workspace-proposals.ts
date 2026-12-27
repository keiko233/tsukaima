import { desc, eq, inArray, sql } from "drizzle-orm";
import {
	GitCli,
	isPathWithinAllowlist,
	measureTaskSnapshot,
	ProposalError,
	sha256Hex,
	type ApprovalRequest,
	type ApprovalRequestInput,
	type DeploymentProposal,
	type DeploymentProposalInput,
	type DeploymentProposalStatus,
	type IterationTask,
	type IterationTaskPatch,
} from "@tsukaima/coding";
import type {
	WorkspaceListProposal,
	WorkspaceProposalMergeOutput,
	WorkspaceProposalRecord,
	WorkspaceTaskStatus,
} from "@tsukaima/contracts";
import {
	codingProposals,
	codingTasks,
	runtimeUpgrades,
	workspaceSessions,
	type TsukaimaDatabase,
} from "@tsukaima/db";
import type { AuditEntry } from "@tsukaima/sdk";
import type { Logger } from "../logging.ts";
import { gitIdentityArgs, readGitIdentity } from "./git-identity.ts";

const GIT_TIMEOUT_MS = 60_000;
const GIT_QUICK_TIMEOUT_MS = 15_000;
const PROPOSAL_DIFF_MAX_BYTES = 1024 * 1024;
const APPROVAL_TTL_MS = 7 * 24 * 60 * 60 * 1_000;
const SAFE_COMMIT = /^[0-9a-f]{7,64}$/u;

export type WorkspaceProposalReasonCode =
	| "base_moved"
	| "detached_head"
	| "merge_failed"
	| "proposal_already_approved"
	| "proposal_already_pending"
	| "proposal_diff_empty"
	| "proposal_diff_failed"
	| "proposal_diff_too_large"
	| "proposal_not_approved"
	| "proposal_not_found"
	| "proposal_not_pending"
	| "proposal_path_not_allowlisted"
	| "proposal_snapshot_incomplete"
	| "proposal_stale"
	| "proposal_unverified"
	| "upgrade_owned_proposal"
	| "working_tree_dirty"
	| "workspace_not_coding"
	| "workspace_not_found"
	| "workspace_running"
	| "workspace_task_missing"
	| "worktree_dirty"
	| "worktree_missing"
	| "worktree_unavailable";

export class WorkspaceProposalError extends Error {
	readonly code: "BAD_REQUEST" | "CONFLICT" | "NOT_FOUND";
	readonly reasonCode: WorkspaceProposalReasonCode;

	constructor(
		code: "BAD_REQUEST" | "CONFLICT" | "NOT_FOUND",
		reasonCode: WorkspaceProposalReasonCode,
		message: string,
	) {
		super(message);
		this.name = "WorkspaceProposalError";
		this.code = code;
		this.reasonCode = reasonCode;
	}
}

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
	readonly repositoryRoot: string;
}

interface ProposalEvidenceResult {
	readonly changedFiles: readonly string[];
	readonly diff: string;
	readonly diffChecksum: string;
	readonly snapshotChecksum: string;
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
 * Loads the newest proposal id/state for each coding task in a single query.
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
			status: codingProposals.status,
			taskId: codingProposals.taskId,
		})
		.from(codingProposals)
		.where(inArray(codingProposals.taskId, unique))
		.orderBy(desc(codingProposals.updatedAtMs));
	for (const row of rows) {
		if (!result.has(row.taskId)) {
			result.set(row.taskId, { id: row.id, state: row.status });
		}
	}
	return result;
}

/**
 * Admin-only governed proposal submission, review, and local merge for coding workspaces.
 *
 * Reuses `DomainCodingStore`, `measureTaskSnapshot`, and `isPathWithinAllowlist` from
 * `@tsukaima/coding`. Never pushes to a remote, never restarts the server, never runs build or
 * dependency install commands, and exposes no model tools.
 */
export class WorkspaceProposalService {
	readonly #audit: WorkspaceProposalServiceOptions["audit"];
	readonly #coding: WorkspaceProposalStorePort;
	readonly #database: WorkspaceProposalServiceOptions["database"];
	readonly #gitCli: GitCli;
	readonly #isRunning: WorkspaceProposalServiceOptions["isRunning"];
	readonly #logger: Logger;
	readonly #onStatusChanged: WorkspaceProposalServiceOptions["onStatusChanged"];
	readonly #repositoryRoot: string;
	#repoLock: Promise<void> = Promise.resolve();

	constructor(options: WorkspaceProposalServiceOptions) {
		this.#audit = options.audit;
		this.#coding = options.coding;
		this.#database = options.database;
		this.#gitCli = new GitCli({ repositoryPath: options.repositoryRoot });
		this.#isRunning = options.isRunning;
		this.#logger = options.logger.child("tsukaima::server::workspace-proposals");
		this.#onStatusChanged = options.onStatusChanged;
		this.#repositoryRoot = options.repositoryRoot;
	}

	#db(): TsukaimaDatabase {
		const database = this.#database();
		if (database === undefined) throw new Error("Domain database is not ready");
		return database;
	}

	async #withRepoLock<T>(body: () => Promise<T>): Promise<T> {
		const previous = this.#repoLock;
		let release!: () => void;
		const current = new Promise<void>((resolve) => {
			release = resolve;
		});
		this.#repoLock = previous.then(() => current);
		await previous;
		try {
			return await body();
		} finally {
			release();
		}
	}

	async submit(input: {
		readonly motivation?: string;
		readonly requestedBy?: string;
		readonly riskAssessment?: string;
		readonly rollbackNotes?: string;
		readonly sessionId: string;
		readonly title?: string;
	}): Promise<WorkspaceProposalRecord> {
		return this.#withRepoLock(async () => {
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

			await this.#assertCleanWorktree(worktreePath);
			const live = await this.#assertCleanLiveCheckout();
			const worktreeHead = await this.#worktreeHead(worktreePath);
			const baseCommit = await this.#resolveAndVerifyBase(row.task.baseRef, live.head, worktreeHead);
			const task = await this.#coding.getTask(row.task.id);
			if (task === null) {
				throw new WorkspaceProposalError(
					"NOT_FOUND",
					"workspace_task_missing",
					"Coding task not found",
				);
			}
			const evidence = await this.#deriveEvidence({
				allowlist: task.constraints.pathAllowlist,
				baseCommit,
				worktreeHead,
				worktreePath,
			});

			const existing = await this.#coding.listProposals(task.id);
			for (const candidate of existing) {
				if (
					candidate.sourceRevision === worktreeHead &&
					candidate.diffChecksum === evidence.diffChecksum &&
					candidate.evidence?.snapshotChecksum === evidence.snapshotChecksum
				) {
					if (candidate.status === "pending_approval") {
						throw new WorkspaceProposalError(
							"CONFLICT",
							"proposal_already_pending",
							"An identical proposal is already pending approval",
						);
					}
					if (candidate.status === "approved") {
						throw new WorkspaceProposalError(
							"CONFLICT",
							"proposal_already_approved",
							"An identical proposal is already approved",
						);
					}
				}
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
				requiresRestart: false,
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
					sessionId: input.sessionId,
					sourceRevision: worktreeHead,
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
		return this.#withRepoLock(async () => {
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
				await this.#verifyProposalAgainstWorktree(proposal, task);
			}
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
			const approvals = await this.#coding.listApprovals({ taskId: task.id });
			for (const req of approvals) {
				if (req.status === "pending" && req.proposalId === proposal.id) {
					if (input.decision === "approve") {
						await this.#coding.approve(req.id, requestedBy, input.note).catch(() => undefined);
					} else {
						await this.#coding.reject(req.id, requestedBy, input.note).catch(() => undefined);
					}
				}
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
		return this.#withRepoLock(async () => {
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
			const live = await this.#assertCleanLiveCheckout();
			await this.#resolveAndVerifyBase(task.baseRef, live.head, proposal.sourceRevision);
			await this.#verifyProposalAgainstWorktree(proposal, task);

			// Atomically claim the approved proposal so concurrent merges cannot both run git merge.
			let claimed: DeploymentProposal;
			try {
				claimed = await this.#coding.transitionProposal(proposal.id, "deploying");
			} catch (error) {
				if (error instanceof ProposalError) {
					throw new WorkspaceProposalError("CONFLICT", "proposal_not_approved", error.message);
				}
				throw error;
			}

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
					{ timeoutMs: GIT_TIMEOUT_MS },
				);
				if (mergeResult.exitCode !== 0) {
					await this.#gitCli.exec(["merge", "--abort"], { timeoutMs: GIT_QUICK_TIMEOUT_MS });
					throw new WorkspaceProposalError(
						"CONFLICT",
						"merge_failed",
						mergeResult.stderr.trim() || "Local merge failed",
					);
				}
				const mergedHeadRes = await this.#gitCli.exec(["rev-parse", "HEAD"], {
					timeoutMs: GIT_QUICK_TIMEOUT_MS,
				});
				const mergedCommit = mergedHeadRes.stdout.trim();
				const ancestorCheck = await this.#gitCli.exec(
					["merge-base", "--is-ancestor", proposal.sourceRevision, mergedCommit],
					{ timeoutMs: GIT_QUICK_TIMEOUT_MS },
				);
				if (ancestorCheck.exitCode !== 0) {
					throw new WorkspaceProposalError(
						"CONFLICT",
						"merge_failed",
						"Merged HEAD does not contain the approved proposal revision",
					);
				}
				const deployed = await this.#coding.transitionProposal(claimed.id, "deployed");
				await this.#coding.updateTask(task.id, {
					status: "completed",
					timeline: [
						...task.timeline,
						{
							atMs: Date.now(),
							detail: `${mergedCommit} (${deployed.id})`,
							outcome: "success",
							tool: "workspace.proposal.merge",
						},
					],
				});
				if (sessionId !== null) {
					this.#onStatusChanged?.({ sessionId, taskId: task.id, taskStatus: "completed" });
				}
				await this.#auditRecord({
					action: "workspace.proposal.merge",
					actorId: requestedBy,
					actorKind: "user",
					payload: {
						baseBranch: live.branch,
						changedFiles: proposal.changedFiles.length,
						mergedCommit,
						proposalId: deployed.id,
						sessionId,
						sourceRevision: proposal.sourceRevision,
						taskId: task.id,
					},
					result: "ok",
					targetId: deployed.id,
					targetKind: "coding-proposal",
				});
				return {
					baseBranch: live.branch,
					mergedCommit,
					proposal: toProposalRecord(deployed, sessionId),
				};
			} catch (error) {
				await this.#coding.transitionProposal(claimed.id, "failed").catch(() => undefined);
				const message = error instanceof Error ? error.message : String(error);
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
		});
	}

	async #loadTaskAndSession(
		taskId: string,
	): Promise<{ readonly sessionId: string | null; readonly task: IterationTask }> {
		const task = await this.#coding.getTask(taskId);
		if (task === null) {
			throw new WorkspaceProposalError("NOT_FOUND", "workspace_task_missing", "Task not found");
		}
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
			.where(
				sql`${runtimeUpgrades.taskId} = ${taskId} AND ${runtimeUpgrades.status} IN ('running', 'ready', 'merging')`,
			)
			.limit(1);
		if (upgrade !== undefined) {
			throw new WorkspaceProposalError(
				"CONFLICT",
				"upgrade_owned_proposal",
				"This proposal belongs to an active upgrade; finalize it from Settings instead",
			);
		}
	}

	async #assertCleanLiveCheckout(): Promise<{ readonly branch: string; readonly head: string }> {
		const branchRes = await this.#gitCli.exec(["rev-parse", "--abbrev-ref", "HEAD"], {
			timeoutMs: GIT_QUICK_TIMEOUT_MS,
		});
		const branch = branchRes.exitCode === 0 ? branchRes.stdout.trim() : "";
		if (branch.length === 0 || branch === "HEAD") {
			throw new WorkspaceProposalError(
				"CONFLICT",
				"detached_head",
				"Repository checkout is in detached HEAD state",
			);
		}
		const statusRes = await this.#gitCli.exec(["status", "--porcelain"], {
			timeoutMs: GIT_QUICK_TIMEOUT_MS,
		});
		if (statusRes.exitCode !== 0 || statusRes.stdout.trim().length > 0) {
			throw new WorkspaceProposalError(
				"CONFLICT",
				"working_tree_dirty",
				"Repository working tree has uncommitted changes",
			);
		}
		const headRes = await this.#gitCli.exec(["rev-parse", "HEAD"], {
			timeoutMs: GIT_QUICK_TIMEOUT_MS,
		});
		const head = headRes.stdout.trim();
		if (headRes.exitCode !== 0 || !SAFE_COMMIT.test(head)) {
			throw new WorkspaceProposalError("CONFLICT", "base_moved", "Cannot resolve repository HEAD");
		}
		return { branch, head };
	}

	async #assertCleanWorktree(worktreePath: string): Promise<void> {
		const status = await this.#gitCli.exec(["-C", worktreePath, "status", "--porcelain"], {
			timeoutMs: GIT_QUICK_TIMEOUT_MS,
		});
		if (status.exitCode !== 0) {
			throw new WorkspaceProposalError(
				"CONFLICT",
				"worktree_unavailable",
				"Workspace worktree is unavailable",
			);
		}
		if (status.stdout.trim().length > 0) {
			throw new WorkspaceProposalError(
				"CONFLICT",
				"worktree_dirty",
				"Workspace worktree has uncommitted changes",
			);
		}
	}

	async #worktreeHead(worktreePath: string): Promise<string> {
		const head = await this.#gitCli.exec(["-C", worktreePath, "rev-parse", "HEAD"], {
			timeoutMs: GIT_QUICK_TIMEOUT_MS,
		});
		const commit = head.stdout.trim();
		if (head.exitCode !== 0 || !SAFE_COMMIT.test(commit)) {
			throw new WorkspaceProposalError(
				"CONFLICT",
				"worktree_unavailable",
				"Cannot resolve workspace worktree HEAD",
			);
		}
		return commit;
	}

	async #resolveAndVerifyBase(
		baseRef: string,
		liveHead: string,
		worktreeHead: string,
	): Promise<string> {
		if (SAFE_COMMIT.test(baseRef) && liveHead !== baseRef) {
			throw new WorkspaceProposalError(
				"CONFLICT",
				"base_moved",
				`Repository HEAD moved from base ${baseRef.slice(0, 12)} to ${liveHead.slice(0, 12)}`,
			);
		}
		const ancestor = await this.#gitCli.exec(
			["merge-base", "--is-ancestor", liveHead, worktreeHead],
			{ timeoutMs: GIT_QUICK_TIMEOUT_MS },
		);
		if (ancestor.exitCode !== 0) {
			throw new WorkspaceProposalError(
				"CONFLICT",
				"base_moved",
				"Repository base moved or diverged from the workspace branch",
			);
		}
		return liveHead;
	}

	async #verifyProposalAgainstWorktree(
		proposal: DeploymentProposal,
		task: IterationTask,
	): Promise<void> {
		if (proposal.evidence === null) {
			throw new WorkspaceProposalError(
				"CONFLICT",
				"proposal_unverified",
				"Proposal lacks server-derived snapshot evidence",
			);
		}
		const worktreePath = task.worktreePath;
		if (worktreePath === undefined || worktreePath.length === 0) {
			throw new WorkspaceProposalError(
				"CONFLICT",
				"worktree_missing",
				"Workspace has no git worktree",
			);
		}
		await this.#assertCleanWorktree(worktreePath);
		const worktreeHead = await this.#worktreeHead(worktreePath);
		if (worktreeHead !== proposal.sourceRevision) {
			throw new WorkspaceProposalError(
				"CONFLICT",
				"proposal_stale",
				"Worktree HEAD changed since this proposal was submitted",
			);
		}
		const liveHeadRes = await this.#gitCli.exec(["rev-parse", "HEAD"], {
			timeoutMs: GIT_QUICK_TIMEOUT_MS,
		});
		const liveHead = liveHeadRes.stdout.trim();
		const baseCommit = await this.#resolveAndVerifyBase(task.baseRef, liveHead, worktreeHead);
		const evidence = await this.#deriveEvidence({
			allowlist: task.constraints.pathAllowlist,
			baseCommit,
			worktreeHead,
			worktreePath,
		});
		if (
			proposal.diffChecksum !== evidence.diffChecksum ||
			proposal.evidence.diffChecksum !== evidence.diffChecksum ||
			proposal.evidence.snapshotChecksum !== evidence.snapshotChecksum
		) {
			throw new WorkspaceProposalError(
				"CONFLICT",
				"proposal_stale",
				"Worktree snapshot no longer matches the recorded proposal evidence",
			);
		}
	}

	async #deriveEvidence(input: {
		readonly allowlist: readonly string[];
		readonly baseCommit: string;
		readonly worktreeHead: string;
		readonly worktreePath: string;
	}): Promise<ProposalEvidenceResult> {
		const diff = await this.#gitCli.exec(
			[
				"-C",
				input.worktreePath,
				"diff",
				"--binary",
				"--no-color",
				"--no-ext-diff",
				`${input.baseCommit}..${input.worktreeHead}`,
			],
			{ maxOutputBytes: PROPOSAL_DIFF_MAX_BYTES, timeoutMs: GIT_TIMEOUT_MS },
		);
		if (diff.exitCode !== 0) {
			throw new WorkspaceProposalError(
				"CONFLICT",
				"proposal_diff_failed",
				diff.stderr.trim() || "Failed to compute diff",
			);
		}
		if (diff.stdoutTruncated) {
			throw new WorkspaceProposalError(
				"CONFLICT",
				"proposal_diff_too_large",
				"Proposal diff exceeds the 1 MiB review limit",
			);
		}
		const names = await this.#gitCli.exec(
			[
				"-C",
				input.worktreePath,
				"diff",
				"--name-only",
				"-z",
				`${input.baseCommit}..${input.worktreeHead}`,
			],
			{ timeoutMs: GIT_QUICK_TIMEOUT_MS },
		);
		if (names.exitCode !== 0 || names.stdoutTruncated) {
			throw new WorkspaceProposalError(
				"CONFLICT",
				"proposal_diff_failed",
				"Failed to list changed files",
			);
		}
		const changedFiles = names.stdout
			.split("\0")
			.map((path) => path.trim())
			.filter((path) => path.length > 0);
		if (changedFiles.length === 0) {
			throw new WorkspaceProposalError(
				"BAD_REQUEST",
				"proposal_diff_empty",
				"Workspace has no committed changes relative to the base revision",
			);
		}
		const effectiveAllowlist = input.allowlist.length === 0 ? ["."] : input.allowlist;
		for (const file of changedFiles) {
			if (!isPathWithinAllowlist(input.worktreePath, effectiveAllowlist, file)) {
				throw new WorkspaceProposalError(
					"BAD_REQUEST",
					"proposal_path_not_allowlisted",
					`Changed file "${file}" is outside the task path allowlist`,
				);
			}
		}
		const snapshot = await measureTaskSnapshot({
			paths: changedFiles,
			repositoryPath: this.#repositoryRoot,
			sourcePath: input.worktreePath,
		});
		if (snapshot.uncoveredPaths.length > 0) {
			throw new WorkspaceProposalError(
				"CONFLICT",
				"proposal_snapshot_incomplete",
				"Snapshot could not cover all changed files",
			);
		}
		return {
			changedFiles,
			diff: diff.stdout,
			diffChecksum: sha256Hex(diff.stdout),
			snapshotChecksum: snapshot.manifest.checksum,
		};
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
