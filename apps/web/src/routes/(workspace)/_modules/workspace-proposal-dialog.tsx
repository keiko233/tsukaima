"use client";

import { useMutation, useQueryClient } from "@tanstack/react-query";
import { GitMerge } from "lucide-react";
import { useState } from "react";
import type { WorkspaceProposalSummary } from "@tsukaima/contracts";
import {
	Banner,
	Button,
	ConfirmDialog,
	Dialog,
	DialogContent,
	Field,
	Textarea,
} from "@tsukaima/ui";
import { client, orpc } from "@/lib/api";
import { errorMessage, useToast } from "@/lib/toast";
import { useConnection } from "@/lib/use-event-stream";
import { m } from "@/paraglide/messages";
import { extractProposalReasonCode } from "./workspace-review-store";

export function ApproveMergeProposalDialog({
	proposal,
	baseBranch,
	onClose,
}: {
	readonly proposal: WorkspaceProposalSummary | null;
	readonly baseBranch: string;
	readonly onClose: () => void;
}) {
	const toast = useToast();
	const queryClient = useQueryClient();
	const { disconnected } = useConnection();
	const [busy, setBusy] = useState(false);
	const [failure, setFailure] = useState<{ message: string; reasonCode: string | null } | null>(
		null,
	);

	const handleClose = (open: boolean) => {
		if (!open && !busy) {
			setFailure(null);
			onClose();
		}
	};

	const handleConfirm = async () => {
		if (!proposal || disconnected || busy) return;
		setBusy(true);
		setFailure(null);
		try {
			if (proposal.status === "pending_approval") {
				await client.admin.workspace.proposals.review({
					decision: "approve",
					proposalId: proposal.id,
				});
			}
			const result = await client.admin.workspace.proposals.merge({
				proposalId: proposal.id,
			});
			await queryClient.invalidateQueries({ queryKey: orpc.admin.workspace.key() });
			toast.success(m.workspace_proposals_merge_done({ branch: result.baseBranch }));
			setFailure(null);
			onClose();
		} catch (error) {
			const reasonCode = extractProposalReasonCode(error);
			setFailure({
				message: errorMessage(error),
				reasonCode,
			});
		} finally {
			setBusy(false);
		}
	};

	const isPendingApproval = proposal?.status === "pending_approval";
	const title = !proposal
		? ""
		: isPendingApproval
			? m.workspace_proposals_merge_title({ title: proposal.title })
			: m.workspace_proposals_merge_title_approved({ title: proposal.title });

	return (
		<ConfirmDialog
			open={proposal !== null}
			onOpenChange={handleClose}
			tone="primary"
			title={title}
			description={
				proposal ? (
					<div className="space-y-3">
						<p>
							{m.workspace_proposals_merge_body({
								branch: baseBranch || "main",
								count: proposal.changedFiles.length,
							})}
						</p>
						{proposal.requiresRestart ? (
							<Banner
								tone="warning"
								variant="block"
								title={m.workspace_proposals_needs_restart()}
							>
								{m.workspace_proposals_merge_restart_notice()}
							</Banner>
						) : null}
						{failure ? (
							<Banner
								tone="danger"
								variant="block"
								title={m.workspace_proposals_merge_failed()}
							>
								<div className="space-y-1">
									<p>{failure.message}</p>
									{failure.reasonCode ? (
										<p className="font-mono text-xs">
											{m.workspace_proposals_reason_code({ code: failure.reasonCode })}
										</p>
									) : null}
								</div>
							</Banner>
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
			confirmDisabled={disconnected}
			onConfirm={() => void handleConfirm()}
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

	const rejectMutation = useMutation(
		orpc.admin.workspace.proposals.review.mutationOptions({
			onError: (error) =>
				toast.error(m.workspace_proposals_reject_failed(), { description: errorMessage(error) }),
			onSuccess: async () => {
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
								if (!proposal) return;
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
