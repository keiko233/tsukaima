import {
	isPathWithinAllowlist,
	measureTaskSnapshot,
	sha256Hex,
	type DeploymentProposal,
	type GitCli,
	type IterationTask,
} from "@tsukaima/coding";

export const PROPOSAL_GIT_TIMEOUT_MS = 60_000;
export const PROPOSAL_GIT_QUICK_TIMEOUT_MS = 15_000;
const PROPOSAL_DIFF_MAX_BYTES = 1024 * 1024;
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

export interface ProposalEvidenceResult {
	readonly changedFiles: readonly string[];
	readonly diff: string;
	readonly diffChecksum: string;
	readonly snapshotChecksum: string;
}

export async function assertCleanLiveCheckout(
	gitCli: GitCli,
): Promise<{ readonly branch: string; readonly head: string }> {
	const branchRes = await gitCli.exec(["rev-parse", "--abbrev-ref", "HEAD"], {
		timeoutMs: PROPOSAL_GIT_QUICK_TIMEOUT_MS,
	});
	const branch = branchRes.exitCode === 0 ? branchRes.stdout.trim() : "";
	if (branch.length === 0 || branch === "HEAD") {
		throw new WorkspaceProposalError(
			"CONFLICT",
			"detached_head",
			"Repository checkout is in detached HEAD state",
		);
	}
	const statusRes = await gitCli.exec(["status", "--porcelain"], {
		timeoutMs: PROPOSAL_GIT_QUICK_TIMEOUT_MS,
	});
	if (statusRes.exitCode !== 0 || statusRes.stdout.trim().length > 0) {
		throw new WorkspaceProposalError(
			"CONFLICT",
			"working_tree_dirty",
			"Repository working tree has uncommitted changes",
		);
	}
	const headRes = await gitCli.exec(["rev-parse", "HEAD"], {
		timeoutMs: PROPOSAL_GIT_QUICK_TIMEOUT_MS,
	});
	const head = headRes.stdout.trim();
	if (headRes.exitCode !== 0 || !SAFE_COMMIT.test(head)) {
		throw new WorkspaceProposalError("CONFLICT", "base_moved", "Cannot resolve repository HEAD");
	}
	return { branch, head };
}

export async function assertCleanWorktree(gitCli: GitCli, worktreePath: string): Promise<void> {
	const status = await gitCli.exec(["-C", worktreePath, "status", "--porcelain"], {
		timeoutMs: PROPOSAL_GIT_QUICK_TIMEOUT_MS,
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

export async function readWorktreeHead(gitCli: GitCli, worktreePath: string): Promise<string> {
	const head = await gitCli.exec(["-C", worktreePath, "rev-parse", "HEAD"], {
		timeoutMs: PROPOSAL_GIT_QUICK_TIMEOUT_MS,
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

export async function resolveAndVerifyBase(
	gitCli: GitCli,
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
	const ancestor = await gitCli.exec(["merge-base", "--is-ancestor", liveHead, worktreeHead], {
		timeoutMs: PROPOSAL_GIT_QUICK_TIMEOUT_MS,
	});
	if (ancestor.exitCode !== 0) {
		throw new WorkspaceProposalError(
			"CONFLICT",
			"base_moved",
			"Repository base moved or diverged from the workspace branch",
		);
	}
	return liveHead;
}

export async function deriveProposalEvidence(input: {
	readonly allowlist: readonly string[];
	readonly baseCommit: string;
	readonly gitCli: GitCli;
	readonly repositoryRoot: string;
	readonly worktreeHead: string;
	readonly worktreePath: string;
}): Promise<ProposalEvidenceResult> {
	const diff = await input.gitCli.exec(
		[
			"-C",
			input.worktreePath,
			"diff",
			"--binary",
			"--no-color",
			"--no-ext-diff",
			`${input.baseCommit}..${input.worktreeHead}`,
		],
		{ maxOutputBytes: PROPOSAL_DIFF_MAX_BYTES, timeoutMs: PROPOSAL_GIT_TIMEOUT_MS },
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
	const names = await input.gitCli.exec(
		[
			"-C",
			input.worktreePath,
			"diff",
			"--name-only",
			"-z",
			`${input.baseCommit}..${input.worktreeHead}`,
		],
		{ timeoutMs: PROPOSAL_GIT_QUICK_TIMEOUT_MS },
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
		repositoryPath: input.repositoryRoot,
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

export async function verifyProposalAgainstWorktree(input: {
	readonly gitCli: GitCli;
	readonly proposal: DeploymentProposal;
	readonly repositoryRoot: string;
	readonly task: IterationTask;
}): Promise<void> {
	const { gitCli, proposal, repositoryRoot, task } = input;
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
	await assertCleanWorktree(gitCli, worktreePath);
	const worktreeHead = await readWorktreeHead(gitCli, worktreePath);
	if (worktreeHead !== proposal.sourceRevision) {
		throw new WorkspaceProposalError(
			"CONFLICT",
			"proposal_stale",
			"Worktree HEAD changed since this proposal was submitted",
		);
	}
	const liveHeadRes = await gitCli.exec(["rev-parse", "HEAD"], {
		timeoutMs: PROPOSAL_GIT_QUICK_TIMEOUT_MS,
	});
	const liveHead = liveHeadRes.stdout.trim();
	const baseCommit = await resolveAndVerifyBase(gitCli, task.baseRef, liveHead, worktreeHead);
	const evidence = await deriveProposalEvidence({
		allowlist: task.constraints.pathAllowlist,
		baseCommit,
		gitCli,
		repositoryRoot,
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
