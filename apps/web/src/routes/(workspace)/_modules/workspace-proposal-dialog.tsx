"use client";

import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { GitMerge } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import type { WorkspaceProposalSummary } from "@tsukaima/contracts";
import {
	Banner,
	Button,
	ConfirmDialog,
	Dialog,
	DialogContent,
	Field,
	Textarea,
	TextLink,
} from "@tsukaima/ui";
import { client, orpc } from "@/lib/api";
import { errorMessage, useToast } from "@/lib/toast";
import { useConnection } from "@/lib/use-event-stream";
import { m } from "@/paraglide/messages";
import { formatProposalError, GIT_IDENTITY_SETTINGS_PATH } from "./workspace-proposal-errors";
import type { ProposalMergeRequest } from "./workspace-review-store";

export function ApproveMergeProposalDialog({
	sessionId,
	request,
	targetBranch,
	isRunning = false,
	onClose,
}: {
	readonly sessionId: string;
	readonly request: ProposalMergeRequest | null;
	readonly targetBranch: string | null;
	readonly isRunning?: boolean;
	readonly onClose: () => void;
}) {
	const toast = useToast();
	const queryClient = useQueryClient();
	const { disconnected } = useConnection();
	const [busy, setBusy] = useState(false);
	const [effectiveProposal, setEffectiveProposal] = useState<WorkspaceProposalSummary | null>(
		request?.proposal ?? null,
	);
	const [requiresFreshReview, setRequiresFreshReview] = useState(false);
	const [identityMissing, setIdentityMissing] = useState(false);
	const inFlightRef = useRef(false);

	useEffect(() => {
		setEffectiveProposal(request?.proposal ?? null);
		setRequiresFreshReview(false);
		setIdentityMissing(false);
		inFlightRef.current = false;
	}, [request]);

	const resolvedBranch = request?.targetBranch !== undefined ? request.targetBranch : targetBranch;
	const hasValidBranch =
		typeof resolvedBranch === "string" &&
		resolvedBranch.trim().length > 0 &&
		resolvedBranch.trim() !== "HEAD";
	const displayBranch = hasValidBranch ? resolvedBranch.trim() : null;

	const expectedDiffChecksum = request?.expectedDiffChecksum ?? effectiveProposal?.diffChecksum;
	const expectedSourceRevision =
		request?.expectedSourceRevision ?? effectiveProposal?.sourceRevision;

	const handleClose = (open: boolean) => {
		if (!open && !busy && !inFlightRef.current) {
			onClose();
		}
	};

	const refreshProposalFromServer = async () => {
		await queryClient.invalidateQueries({ queryKey: orpc.admin.workspace.key() });
		if (!effectiveProposal) return;
		try {
			const latest = await client.admin.workspace.get({ sessionId });
			const match = latest?.proposals.find((item) => item.id === effectiveProposal.id);
			if (match) setEffectiveProposal(match);
		} catch {
			// Invalidated query will converge on next refetch.
		}
	};

	const handleConfirm = async () => {
		if (!effectiveProposal || disconnected || isRunning || busy || inFlightRef.current) return;
		if (displayBranch === null || requiresFreshReview) return;
		inFlightRef.current = true;
		setBusy(true);
		setIdentityMissing(false);
		try {
			const identity = {
				...(expectedDiffChecksum ? { expectedDiffChecksum } : {}),
				...(expectedSourceRevision ? { expectedSourceRevision } : {}),
			};
			if (effectiveProposal.status === "pending_approval") {
				const approved = await client.admin.workspace.proposals.review({
					decision: "approve",
					proposalId: effectiveProposal.id,
					...identity,
				});
				// W1: Record approved state immediately so a retry after merge failure skips approve.
				setEffectiveProposal((current) =>
					current
						? {
								...current,
								changedFiles: approved.changedFiles,
								diffChecksum: approved.diffChecksum,
								requiresRestart: approved.requiresRestart,
								sourceRevision: approved.sourceRevision,
								status: approved.status,
							}
						: current,
				);
			}
			const result = await client.admin.workspace.proposals.merge({
				proposalId: effectiveProposal.id,
				...identity,
			});
			await queryClient.invalidateQueries({ queryKey: orpc.admin.workspace.key() });
			toast.success(m.workspace_proposals_merge_done({ branch: result.baseBranch }));
			onClose();
		} catch (error) {
			const formatted = formatProposalError(error);
			await refreshProposalFromServer();
			if (formatted.identityMissing) {
				setIdentityMissing(true);
			}
			if (formatted.identityMismatch) {
				setRequiresFreshReview(true);
				throw new Error(
					`${m.workspace_proposal_changed_reload()}${formatted.reasonCode ? ` (${m.workspace_proposals_reason_code({ code: formatted.reasonCode })})` : ""}`,
					{ cause: error },
				);
			}
			throw new Error(formatted.message, { cause: error });
		} finally {
			inFlightRef.current = false;
			setBusy(false);
		}
	};

	const isPendingApproval = effectiveProposal?.status === "pending_approval";
	const title = !effectiveProposal
		? ""
		: isPendingApproval
			? m.workspace_proposals_merge_title({ title: effectiveProposal.title })
			: m.workspace_proposals_merge_title_approved({ title: effectiveProposal.title });

	return (
		<ConfirmDialog
			open={request !== null && effectiveProposal !== null}
			onOpenChange={handleClose}
			tone="primary"
			title={title}
			description={
				effectiveProposal ? (
					<div className="space-y-3">
						{displayBranch ? (
							<p>
								{m.workspace_proposals_merge_body({
									branch: displayBranch,
									count: effectiveProposal.changedFiles.length,
								})}
							</p>
						) : (
							<Banner tone="warning" variant="block" title={m.workspace_merge_no_target_branch()} />
						)}
						{effectiveProposal.changedFiles.length > 0 ? (
							<div className="space-y-1">
								<div className="text-xs font-medium text-ink-soft">
									{m.workspace_merge_files_label()}
								</div>
								<ul className="max-h-36 overflow-y-auto rounded-lg border border-border bg-sunk px-2.5 py-2 font-mono text-xs text-ink">
									{effectiveProposal.changedFiles.map((file) => (
										<li key={file} className="truncate py-0.5">
											{file}
										</li>
									))}
								</ul>
							</div>
						) : null}
						{isRunning ? (
							<Banner tone="warning" variant="block" title={m.workspace_merge_disabled_running()} />
						) : null}
						{effectiveProposal.requiresRestart ? (
							<Banner tone="warning" variant="block" title={m.workspace_proposals_needs_restart()}>
								{m.workspace_proposals_merge_restart_notice()}
							</Banner>
						) : null}
						{identityMissing ? (
							<div>
								<TextLink render={<Link to={GIT_IDENTITY_SETTINGS_PATH} />}>
									{m.workspace_open_git_identity_setting()}
								</TextLink>
							</div>
						) : null}
					</div>
				) : null
			}
			confirmLabel={
				isPendingApproval
					? m.workspace_proposals_merge_confirm()
					: m.workspace_proposals_merge_confirm_approved()
			}
			confirmIcon={<GitMerge aria-hidden="true" />}
			loading={busy}
			confirmDisabled={disconnected || isRunning || displayBranch === null || requiresFreshReview}
			onConfirm={handleConfirm}
		/>
	);
}

export function RejectProposalDialog({
	proposal,
	onClose,
}: {
	readonly proposal: WorkspaceProposalSummary | null;
	readonly onClose: () => void;
}) {
	const toast = useToast();
	const queryClient = useQueryClient();
	const { disconnected } = useConnection();
	const [note, setNote] = useState("");
	const inFlightRef = useRef(false);

	const rejectMutation = useMutation(
		orpc.admin.workspace.proposals.review.mutationOptions({
			onError: (error) => {
				inFlightRef.current = false;
				toast.error(m.workspace_proposals_reject_failed(), { description: errorMessage(error) });
			},
			onSuccess: async () => {
				inFlightRef.current = false;
				setNote("");
				onClose();
				toast.success(m.workspace_proposals_rejected_done());
				await queryClient.invalidateQueries({ queryKey: orpc.admin.workspace.key() });
			},
		}),
	);

	return (
		<Dialog
			open={proposal !== null}
			onOpenChange={(open) => {
				if (!open && !rejectMutation.isPending) {
					setNote("");
					onClose();
				}
			}}
		>
			<DialogContent
				title={proposal ? `${m.workspace_proposals_reject()}「${proposal.title}」` : ""}
				footer={
					<>
						<Button size="sm" variant="ghost" onClick={onClose}>
							{m.cancel()}
						</Button>
						<Button
							size="sm"
							variant="danger"
							filled
							loading={rejectMutation.isPending}
							disabled={disconnected || rejectMutation.isPending}
							onClick={() => {
								if (!proposal || inFlightRef.current) return;
								inFlightRef.current = true;
								const trimmed = note.trim();
								rejectMutation.mutate({
									decision: "reject",
									proposalId: proposal.id,
									...(trimmed.length > 0 ? { note: trimmed } : {}),
								});
							}}
						>
							{m.workspace_proposals_reject()}
						</Button>
					</>
				}
			>
				<Field label={m.workspace_proposals_reject_note()}>
					<Textarea value={note} onValueChange={setNote} rows={3} />
				</Field>
			</DialogContent>
		</Dialog>
	);
}
