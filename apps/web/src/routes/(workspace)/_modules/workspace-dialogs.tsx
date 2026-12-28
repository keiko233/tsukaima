"use client";

import { useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import type { SessionDetail, WorkspaceDetail, WorkspaceProposalSummary } from "@tsukaima/contracts";
import { orpc } from "@/lib/api";
import { VoiceCallModal } from "../../(messaging)/_modules/voice-call-modal";
import {
	DeleteSessionDialog,
	RenameSessionDialog,
} from "../../_modules/shell/chat-tree-dialogs";
import {
	ApproveMergeProposalDialog,
	RejectProposalDialog,
} from "./workspace-proposal-dialog";
import { WorkspaceTagsDialog } from "./workspace-tags-dialog";

export function WorkspaceDialogs({
	detail,
	workspaceDetail,
	mergeTarget,
	rejectTarget,
	renameOpen,
	tagsOpen,
	deleteOpen,
	voiceCallOpen,
	onCloseMerge,
	onCloseReject,
	onCloseRename,
	onTagsOpenChange,
	onCloseDelete,
	onArchiveInstead,
	onCloseVoiceCall,
}: {
	readonly detail: SessionDetail;
	readonly workspaceDetail: WorkspaceDetail | null | undefined;
	readonly mergeTarget: WorkspaceProposalSummary | null;
	readonly rejectTarget: WorkspaceProposalSummary | null;
	readonly renameOpen: boolean;
	readonly tagsOpen: boolean;
	readonly deleteOpen: boolean;
	readonly voiceCallOpen: boolean;
	readonly onCloseMerge: () => void;
	readonly onCloseReject: () => void;
	readonly onCloseRename: () => void;
	readonly onTagsOpenChange: (open: boolean) => void;
	readonly onCloseDelete: () => void;
	readonly onArchiveInstead: () => void;
	readonly onCloseVoiceCall: () => void;
}) {
	const navigate = useNavigate();
	const queryClient = useQueryClient();
	const title = workspaceDetail?.workspace.title ?? detail.title;

	return (
		<>
			<ApproveMergeProposalDialog
				proposal={mergeTarget}
				baseBranch={workspaceDetail?.workspace.baseRef ?? "main"}
				onClose={onCloseMerge}
			/>
			<RejectProposalDialog proposal={rejectTarget} onClose={onCloseReject} />
			<RenameSessionDialog
				session={renameOpen ? { id: detail.id, title } : null}
				initialTitle={title}
				onClose={onCloseRename}
			/>
			<WorkspaceTagsDialog
				open={tagsOpen}
				onOpenChange={onTagsOpenChange}
				sessionId={detail.id}
				tags={workspaceDetail?.workspace.tags ?? []}
			/>
			<DeleteSessionDialog
				session={
					deleteOpen
						? {
								id: detail.id,
								title,
								isReceiving: detail.isReceiving,
								status: detail.status,
							}
						: null
				}
				isLastSession
				onClose={onCloseDelete}
				onArchiveInstead={onArchiveInstead}
				onDeleted={async () => {
					await queryClient.invalidateQueries({ queryKey: orpc.admin.workspace.key() });
					await navigate({ to: "/workspace" });
				}}
			/>
			<VoiceCallModal
				conversationId={detail.id}
				open={voiceCallOpen}
				sessionTitle={title}
				onClose={onCloseVoiceCall}
			/>
		</>
	);
}
