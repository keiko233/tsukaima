import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { useRef } from "react";
import { orpc } from "@/lib/api";
import { useToast } from "@/lib/toast";
import { m } from "@/paraglide/messages";
import {
	extractProposalConflictFiles,
	extractProposalReasonCode,
} from "./workspace-review-store";

export const GIT_IDENTITY_SETTINGS_PATH = "/settings/system" as const;

export function isProposalIdentityMismatch(reasonCode: string | null): boolean {
	return reasonCode === "proposal_checksum_mismatch" || reasonCode === "proposal_stale";
}

export function isGitIdentityMissing(reasonCode: string | null): boolean {
	return reasonCode === "git_identity_missing";
}

export function isBaseConflict(reasonCode: string | null): boolean {
	return reasonCode === "base_conflict" || reasonCode === "base_conflict_abort_failed";
}

function formatConflictFilesList(files: readonly string[]): string {
	const shown = files.slice(0, 3).join(", ");
	const remaining = files.length - 3;
	return remaining > 0
		? m.workspace_reason_base_conflict_more({ count: remaining, files: shown })
		: shown;
}

export function buildResolveConflictPrompt(files: readonly string[]): string {
	if (files.length === 0) return m.workspace_resolve_conflict_prompt();
	return m.workspace_resolve_conflict_prompt_files({
		files: files.map((file) => `- ${file}`).join("\n"),
	});
}

export function proposalReasonMessage(
	reasonCode: string | null,
	conflictFiles: readonly string[] = [],
): string | null {
	switch (reasonCode) {
		case "approval_expired":
			return m.workspace_reason_approval_expired();
		case "approval_not_pending":
			return m.workspace_reason_approval_not_pending();
		case "base_conflict":
			return conflictFiles.length > 0
				? m.workspace_reason_base_conflict_files({ files: formatConflictFilesList(conflictFiles) })
				: m.workspace_reason_base_conflict();
		case "base_conflict_abort_failed":
			return m.workspace_reason_base_conflict_abort_failed();
		case "base_moved":
			return m.workspace_reason_base_moved();
		case "dependencies_changed":
			return m.workspace_reason_dependencies_changed();
		case "detached_head":
			return m.workspace_reason_detached_head();
		case "git_identity_missing":
			return m.workspace_reason_git_identity_missing();
		case "merge_failed":
			return m.workspace_reason_merge_failed();
		case "merge_head_present":
			return m.workspace_reason_merge_head_present();
		case "proposal_allowlist_invalid":
			return m.workspace_reason_proposal_allowlist_invalid();
		case "proposal_already_approved":
			return m.workspace_reason_proposal_already_approved();
		case "proposal_already_pending":
			return m.workspace_reason_proposal_already_pending();
		case "proposal_checksum_mismatch":
			return m.workspace_reason_proposal_checksum_mismatch();
		case "proposal_commit_failed":
			return m.workspace_reason_proposal_commit_failed();
		case "proposal_diff_empty":
			return m.workspace_reason_proposal_diff_empty();
		case "proposal_diff_failed":
			return m.workspace_reason_proposal_diff_failed();
		case "proposal_diff_too_large":
			return m.workspace_reason_proposal_diff_too_large();
		case "proposal_forbidden_file":
			return m.workspace_reason_proposal_forbidden_file();
		case "proposal_not_approved":
			return m.workspace_reason_proposal_not_approved();
		case "proposal_not_found":
			return m.workspace_reason_proposal_not_found();
		case "proposal_not_pending":
			return m.workspace_reason_proposal_not_pending();
		case "proposal_path_not_allowlisted":
			return m.workspace_reason_proposal_path_not_allowlisted();
		case "proposal_snapshot_incomplete":
			return m.workspace_reason_proposal_snapshot_incomplete();
		case "proposal_stale":
			return m.workspace_reason_proposal_stale();
		case "proposal_submodule_forbidden":
			return m.workspace_reason_proposal_submodule_forbidden();
		case "proposal_symlink_escape":
			return m.workspace_reason_proposal_symlink_escape();
		case "proposal_unverified":
			return m.workspace_reason_proposal_unverified();
		case "upgrade_owned_proposal":
			return m.workspace_reason_upgrade_owned_proposal();
		case "working_tree_dirty":
			return m.workspace_reason_working_tree_dirty();
		case "workspace_not_coding":
			return m.workspace_reason_workspace_not_coding();
		case "workspace_not_found":
			return m.workspace_reason_workspace_not_found();
		case "workspace_running":
			return m.workspace_reason_workspace_running();
		case "workspace_task_missing":
			return m.workspace_reason_workspace_task_missing();
		case "worktree_dirty":
			return m.workspace_reason_worktree_dirty();
		case "worktree_missing":
			return m.workspace_reason_worktree_missing();
		case "worktree_unavailable":
			return m.workspace_reason_worktree_unavailable();
		default:
			return null;
	}
}

export function formatProposalError(error: unknown): {
	readonly reasonCode: string | null;
	readonly conflictFiles: readonly string[];
	readonly message: string;
	readonly identityMissing: boolean;
	readonly identityMismatch: boolean;
	readonly baseConflict: boolean;
} {
	const reasonCode = extractProposalReasonCode(error);
	const conflictFiles = extractProposalConflictFiles(error);
	const known = proposalReasonMessage(reasonCode, conflictFiles);
	// P-WS-19: Never surface raw server English for unknown codes or refusals.
	const base = known ?? m.workspace_reason_unknown();
	const message = reasonCode
		? `${base} (${m.workspace_proposals_reason_code({ code: reasonCode })})`
		: base;
	return {
		baseConflict: isBaseConflict(reasonCode),
		conflictFiles,
		identityMismatch: isProposalIdentityMismatch(reasonCode),
		identityMissing: isGitIdentityMissing(reasonCode),
		message,
		reasonCode,
	};
}

export function useWorkspaceProposalSubmit(
	sessionId: string,
	options?: {
		readonly onResolveConflict?: ((prompt: string) => void | Promise<unknown>) | undefined;
	},
) {
	const toast = useToast();
	const navigate = useNavigate();
	const queryClient = useQueryClient();
	const inFlightRef = useRef(false);

	const mutation = useMutation(
		orpc.admin.workspace.proposals.submit.mutationOptions({
			onError: (error) => {
				inFlightRef.current = false;
				const formatted = formatProposalError(error);
				const onResolve = options?.onResolveConflict;
				toast.error(m.workspace_submit_review_failed(), {
					description: formatted.message,
					...(formatted.identityMissing
						? {
								action: {
									label: m.workspace_open_git_identity_setting(),
									onSelect: () => void navigate({ to: GIT_IDENTITY_SETTINGS_PATH }),
								},
							}
						: formatted.baseConflict && onResolve !== undefined
							? {
									action: {
										label: m.workspace_resolve_conflict_action(),
										onSelect: () =>
											void onResolve(buildResolveConflictPrompt(formatted.conflictFiles)),
									},
								}
							: {}),
				});
			},
			onSuccess: async () => {
				inFlightRef.current = false;
				toast.success(m.workspace_submit_review_done());
				await queryClient.invalidateQueries({ queryKey: orpc.admin.workspace.key() });
			},
		}),
	);

	return {
		isPending: mutation.isPending,
		submit: () => {
			if (inFlightRef.current || mutation.isPending) return;
			inFlightRef.current = true;
			mutation.mutate({ sessionId });
		},
	};
}
