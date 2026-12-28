export const PROPOSAL_GIT_TIMEOUT_MS = 60_000;
export const PROPOSAL_GIT_QUICK_TIMEOUT_MS = 15_000;

export type WorkspaceProposalReasonCode =
	| "approval_expired"
	| "approval_not_pending"
	| "base_conflict"
	| "base_merge_abort_failed"
	| "base_merge_failed"
	| "base_moved"
	| "dependencies_changed"
	| "detached_head"
	| "git_identity_missing"
	| "merge_failed"
	| "merge_head_present"
	| "proposal_allowlist_invalid"
	| "proposal_already_approved"
	| "proposal_already_pending"
	| "proposal_checksum_mismatch"
	| "proposal_commit_failed"
	| "proposal_diff_empty"
	| "proposal_diff_failed"
	| "proposal_diff_too_large"
	| "proposal_forbidden_file"
	| "proposal_not_approved"
	| "proposal_not_found"
	| "proposal_not_pending"
	| "proposal_path_not_allowlisted"
	| "proposal_snapshot_incomplete"
	| "proposal_stale"
	| "proposal_submodule_forbidden"
	| "proposal_symlink_escape"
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

export interface WorkspaceProposalErrorDetails {
	readonly files?: readonly string[];
	readonly totalFiles?: number;
}

export class WorkspaceProposalError extends Error {
	readonly code: "BAD_REQUEST" | "CONFLICT" | "NOT_FOUND";
	readonly files?: readonly string[];
	readonly reasonCode: WorkspaceProposalReasonCode;
	readonly totalFiles?: number;

	constructor(
		code: "BAD_REQUEST" | "CONFLICT" | "NOT_FOUND",
		reasonCode: WorkspaceProposalReasonCode,
		message: string,
		details?: WorkspaceProposalErrorDetails,
	) {
		super(message);
		this.name = "WorkspaceProposalError";
		this.code = code;
		this.reasonCode = reasonCode;
		if (details?.files !== undefined) this.files = details.files;
		if (details?.totalFiles !== undefined) this.totalFiles = details.totalFiles;
	}
}
