import { access } from "node:fs/promises";
import { isAbsolute, resolve } from "node:path";
import {
	HARDENED_GIT_ENV,
	ProposalError,
	type DeploymentProposal,
	type DeploymentProposalStatus,
	type GitCli,
	type IterationTask,
	type IterationTaskPatch,
} from "@tsukaima/coding";
import type { WorkspaceTaskStatus } from "@tsukaima/contracts";
import type { AuditEntry } from "@tsukaima/sdk";
import type { Logger } from "../logging.ts";
import { gitIdentityArgs, gitIdentityEnv, type GitIdentity } from "./git-identity.ts";
import {
	PROPOSAL_GIT_QUICK_TIMEOUT_MS,
	PROPOSAL_GIT_TIMEOUT_MS,
	WorkspaceProposalError,
	hasMergeHead,
	resolveHardenedGitArgs,
} from "./workspace-proposal-git.ts";

export interface ProposalMergeExecutionResult {
	readonly mergedCommit: string;
	readonly proposal: DeploymentProposal;
}

async function hasLandedInHead(
	gitCli: GitCli,
	hardenedArgs: readonly string[],
	sourceRevision: string,
): Promise<boolean> {
	try {
		const check = await gitCli.exec(
			[...hardenedArgs, "merge-base", "--is-ancestor", sourceRevision, "HEAD"],
			{ env: HARDENED_GIT_ENV, timeoutMs: PROPOSAL_GIT_QUICK_TIMEOUT_MS },
		);
		return check.exitCode === 0;
	} catch {
		return false;
	}
}

async function hasIndexLock(
	gitCli: GitCli,
	hardenedArgs: readonly string[],
): Promise<boolean | "unknown"> {
	try {
		const res = await gitCli.exec([...hardenedArgs, "rev-parse", "--git-path", "index.lock"], {
			env: HARDENED_GIT_ENV,
			timeoutMs: PROPOSAL_GIT_QUICK_TIMEOUT_MS,
		});
		if (res.exitCode !== 0) return "unknown";
		const rawPath = res.stdout.trim();
		if (rawPath.length === 0) return "unknown";
		const lockPath = isAbsolute(rawPath) ? rawPath : resolve(gitCli.repositoryPath, rawPath);
		return await access(lockPath).then(
			() => true,
			(error: NodeJS.ErrnoException) => (error.code === "ENOENT" ? false : "unknown"),
		);
	} catch {
		return "unknown";
	}
}

/**
 * Check whether the live checkout is cleanly idle (no MERGE_HEAD, no index.lock, clean status).
 * Never throws; returns `"unknown"` whenever any check fails or cannot run.
 */
async function assessMergeCheckoutState(
	gitCli: GitCli,
	hardenedArgs: readonly string[],
): Promise<"clean" | "dirty" | "unknown"> {
	try {
		if (await hasMergeHead(gitCli)) return "dirty";
	} catch {
		return "unknown";
	}
	const lockState = await hasIndexLock(gitCli, hardenedArgs);
	if (lockState === "unknown") return "unknown";
	if (lockState) return "dirty";
	try {
		const statusAfter = await gitCli.exec([...hardenedArgs, "status", "--porcelain"], {
			env: HARDENED_GIT_ENV,
			timeoutMs: PROPOSAL_GIT_QUICK_TIMEOUT_MS,
		});
		if (statusAfter.exitCode !== 0 || statusAfter.stdoutTruncated) return "unknown";
		return statusAfter.stdout.trim().length > 0 ? "dirty" : "clean";
	} catch {
		return "unknown";
	}
}

/**
 * Execute the two-phase local merge for an already-verified approved proposal:
 * - Phase A (before HEAD moves): cleanly aborts on failure; restores `approved` only when
 *   cleanliness is positively verified (no `MERGE_HEAD`, no `index.lock`, clean status).
 *   Unknown or dirty state transitions to `failed` and never throws from the catch handler.
 * - Phase B (after HEAD moves): never marks `failed`; logs errors for `recover()` to reconcile.
 */
export async function executeProposalMerge(input: {
	readonly auditRecord: (entry: AuditEntry) => Promise<void>;
	readonly baseBranch: string;
	readonly coding: {
		transitionProposal(id: string, toStatus: DeploymentProposalStatus): Promise<DeploymentProposal>;
		updateTask(id: string, patch: IterationTaskPatch): Promise<IterationTask>;
	};
	readonly gitCli: GitCli;
	readonly identity: GitIdentity;
	readonly logger: Logger;
	readonly onStatusChanged?:
		| ((event: {
				readonly sessionId: string;
				readonly taskId: string | null;
				readonly taskStatus: WorkspaceTaskStatus | null;
		  }) => void)
		| undefined;
	readonly proposal: DeploymentProposal;
	readonly requestedBy: string;
	readonly sessionId: string | null;
	readonly task: IterationTask;
}): Promise<ProposalMergeExecutionResult> {
	const {
		auditRecord,
		baseBranch,
		coding,
		gitCli,
		identity,
		logger,
		onStatusChanged,
		proposal,
		requestedBy,
		sessionId,
		task,
	} = input;
	const hardenedArgs = await resolveHardenedGitArgs(gitCli, gitCli.repositoryPath);

	let claimed: DeploymentProposal;
	try {
		claimed = await coding.transitionProposal(proposal.id, "deploying");
	} catch (error) {
		if (error instanceof ProposalError) {
			throw new WorkspaceProposalError("CONFLICT", "proposal_not_approved", error.message);
		}
		throw error;
	}

	let mergedCommit: string;
	let abortIncomplete = false;
	try {
		const mergeResult = await gitCli.exec(
			[
				...hardenedArgs,
				...gitIdentityArgs(identity),
				"merge",
				"--no-ff",
				"--no-edit",
				"--no-verify",
				"--no-gpg-sign",
				"-m",
				`merge(workspace): ${proposal.title}`,
				proposal.sourceRevision,
			],
			{
				env: { ...HARDENED_GIT_ENV, ...gitIdentityEnv(identity) },
				timeoutMs: PROPOSAL_GIT_TIMEOUT_MS,
			},
		);
		if (mergeResult.exitCode !== 0) {
			let abortFailed = false;
			if (await hasMergeHead(gitCli).catch(() => true)) {
				const abort = await gitCli
					.exec([...hardenedArgs, "merge", "--abort"], {
						env: HARDENED_GIT_ENV,
						timeoutMs: PROPOSAL_GIT_QUICK_TIMEOUT_MS,
					})
					.catch(() => ({ exitCode: 1 }));
				abortFailed = abort.exitCode !== 0;
			}
			const checkoutState = await assessMergeCheckoutState(gitCli, hardenedArgs);
			abortIncomplete = abortFailed || checkoutState !== "clean";
			const dirtyNote = abortIncomplete ? " (merge abort incomplete; inspect checkout)" : "";
			throw new WorkspaceProposalError(
				"CONFLICT",
				"merge_failed",
				`${mergeResult.stderr.trim() || "Local merge failed"}${dirtyNote}`,
			);
		}
		const mergedHeadRes = await gitCli.exec([...hardenedArgs, "rev-parse", "HEAD"], {
			env: HARDENED_GIT_ENV,
			timeoutMs: PROPOSAL_GIT_QUICK_TIMEOUT_MS,
		});
		mergedCommit = mergedHeadRes.stdout.trim();
		const ancestorCheck = await gitCli.exec(
			[...hardenedArgs, "merge-base", "--is-ancestor", proposal.sourceRevision, mergedCommit],
			{ env: HARDENED_GIT_ENV, timeoutMs: PROPOSAL_GIT_QUICK_TIMEOUT_MS },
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
		const landed = await hasLandedInHead(gitCli, hardenedArgs, proposal.sourceRevision);
		if (landed) {
			// The merge commit exists and only reading it back failed: recover() settles the claim.
			logger.error("merge landed but could not be verified; recover() will settle it", {
				error: message,
				proposalId: claimed.id,
			});
			throw error;
		}
		let restoreStatus: DeploymentProposalStatus = "failed";
		if (!abortIncomplete) {
			const checkoutState = await assessMergeCheckoutState(gitCli, hardenedArgs);
			if (checkoutState === "clean") {
				restoreStatus = "approved";
			}
		}
		await coding.transitionProposal(claimed.id, restoreStatus).catch((transitionErr) => {
			logger.error("failed to restore proposal status after merge failure", {
				error: transitionErr instanceof Error ? transitionErr.message : String(transitionErr),
				proposalId: claimed.id,
				restoreStatus,
			});
		});
		await auditRecord({
			action: "workspace.proposal.merge",
			actorId: requestedBy,
			actorKind: "user",
			payload: {
				proposalId: claimed.id,
				restoredStatus: restoreStatus,
				sessionId,
				taskId: task.id,
			},
			reason: message,
			result: "failed",
			targetId: claimed.id,
			targetKind: "coding-proposal",
		}).catch(() => undefined);
		throw error;
	}

	// Phase B: HEAD has moved. Never mark `failed`; log errors for recover().
	let finalProposal: DeploymentProposal = claimed;
	try {
		finalProposal = await coding.transitionProposal(claimed.id, "deployed");
	} catch (error) {
		logger.error("post-merge proposal transition to deployed failed; recover() will retry", {
			error: error instanceof Error ? error.message : String(error),
			mergedCommit,
			proposalId: claimed.id,
		});
	}
	try {
		await coding.updateTask(task.id, {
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
			onStatusChanged?.({ sessionId, taskId: task.id, taskStatus: "completed" });
		}
	} catch (error) {
		logger.error("post-merge task bookkeeping failed; recover() will retry if needed", {
			error: error instanceof Error ? error.message : String(error),
			mergedCommit,
			proposalId: finalProposal.id,
			taskId: task.id,
		});
	}
	await auditRecord({
		action: "workspace.proposal.merge",
		actorId: requestedBy,
		actorKind: "user",
		payload: {
			baseBranch,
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
	return { mergedCommit, proposal: finalProposal };
}
