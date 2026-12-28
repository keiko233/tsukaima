import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { useRef } from "react";
import { orpc } from "@/lib/api";
import { errorMessage, useToast } from "@/lib/toast";
import { m } from "@/paraglide/messages";
import { extractProposalReasonCode } from "./workspace-review-store";

export const GIT_IDENTITY_SETTINGS_PATH = "/settings/system" as const;

export function isProposalIdentityMismatch(reasonCode: string | null): boolean {
	return reasonCode === "proposal_checksum_mismatch" || reasonCode === "proposal_stale";
}

export function isGitIdentityMissing(reasonCode: string | null): boolean {
	return reasonCode === "git_identity_missing";
}

export function proposalReasonMessage(reasonCode: string | null): string | null {
	switch (reasonCode) {
		case "git_identity_missing":
			return m.workspace_reason_git_identity_missing();
		case "proposal_checksum_mismatch":
			return m.workspace_reason_proposal_checksum_mismatch();
		case "proposal_stale":
			return m.workspace_reason_proposal_stale();
		case "proposal_commit_failed":
			return m.workspace_reason_proposal_commit_failed();
		case "proposal_forbidden_file":
			return m.workspace_reason_proposal_forbidden_file();
		case "proposal_submodule_forbidden":
			return m.workspace_reason_proposal_submodule_forbidden();
		case "proposal_symlink_escape":
			return m.workspace_reason_proposal_symlink_escape();
		default:
			return null;
	}
}

export function formatProposalError(error: unknown): {
	readonly reasonCode: string | null;
	readonly message: string;
	readonly identityMissing: boolean;
	readonly identityMismatch: boolean;
} {
	const reasonCode = extractProposalReasonCode(error);
	const known = proposalReasonMessage(reasonCode);
	const fallback = errorMessage(error);
	const message = known
		? reasonCode
			? `${known} (${m.workspace_proposals_reason_code({ code: reasonCode })})`
			: known
		: reasonCode
			? `${fallback} (${m.workspace_proposals_reason_code({ code: reasonCode })})`
			: fallback;
	return {
		identityMismatch: isProposalIdentityMismatch(reasonCode),
		identityMissing: isGitIdentityMissing(reasonCode),
		message,
		reasonCode,
	};
}

export function useWorkspaceProposalSubmit(sessionId: string) {
	const toast = useToast();
	const navigate = useNavigate();
	const queryClient = useQueryClient();
	const inFlightRef = useRef(false);

	const mutation = useMutation(
		orpc.admin.workspace.proposals.submit.mutationOptions({
			onError: (error) => {
				inFlightRef.current = false;
				const formatted = formatProposalError(error);
				toast.error(m.workspace_submit_review_failed(), {
					description: formatted.message,
					...(formatted.identityMissing
						? {
								action: {
									label: m.workspace_open_git_identity_setting(),
									onSelect: () => void navigate({ to: GIT_IDENTITY_SETTINGS_PATH }),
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
