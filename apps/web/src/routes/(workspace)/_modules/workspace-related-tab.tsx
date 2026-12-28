"use client";

import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { GitMerge, MessageSquare } from "lucide-react";
import { useEffect, useState } from "react";
import type { WorkspaceDetail, WorkspaceProposalSummary } from "@tsukaima/contracts";
import {
	Button,
	Field,
	Input,
	KeyValue,
	SectionLabel,
	Tag,
	type KeyValueItem,
} from "@tsukaima/ui";
import { orpc } from "@/lib/api";
import { errorMessage, useToast } from "@/lib/toast";
import { useConnection } from "@/lib/use-event-stream";
import { m } from "@/paraglide/messages";
import { RelatedTab } from "../../(messaging)/_modules/session-panel/session-panel";
import { isNonCodingWorkspace } from "./workspace-header";
import { parseWorkspaceTags } from "./workspace-tags-dialog";

function proposalStatusLabel(status: string): string {
	switch (status) {
		case "draft":
			return m.workspace_proposal_status_draft();
		case "pending_approval":
			return m.workspace_proposal_status_pending_approval();
		case "approved":
			return m.workspace_proposal_status_approved();
		case "rejected":
			return m.workspace_proposal_status_rejected();
		case "deploying":
			return m.workspace_proposal_status_deploying();
		case "deployed":
			return m.workspace_proposal_status_deployed();
		case "failed":
			return m.workspace_proposal_status_failed();
		case "cancelled":
			return m.workspace_proposal_status_cancelled();
		case "rolled_back":
			return m.workspace_proposal_status_rolled_back();
		default:
			return status;
	}
}

export function WorkspaceRelatedTab({
	sessionId,
	workspaceDetail,
	isRunning = false,
	onApproveMergeProposal,
	onRejectProposal,
}: {
	readonly sessionId: string;
	readonly workspaceDetail: WorkspaceDetail | null | undefined;
	readonly isRunning?: boolean;
	readonly onApproveMergeProposal?: ((proposal: WorkspaceProposalSummary) => void) | undefined;
	readonly onRejectProposal?: ((proposal: WorkspaceProposalSummary) => void) | undefined;
}) {
	const toast = useToast();
	const queryClient = useQueryClient();
	const { disconnected } = useConnection();
	const workspace = workspaceDetail?.workspace;
	const nonCoding = isNonCodingWorkspace(workspace);
	const savedTags = workspace?.tags ?? [];
	const [tagsInput, setTagsInput] = useState(savedTags.join(", "));

	useEffect(() => {
		setTagsInput(savedTags.join(", "));
	}, [savedTags.join(","), sessionId]); // eslint-disable-line react-hooks/exhaustive-deps

	const updateTags = useMutation(
		orpc.admin.workspace.update.mutationOptions({
			onError: (error) =>
				toast.error(m.workspace_tags_save_failed(), { description: errorMessage(error) }),
		}),
	);

	const saveTags = () => {
		const previousTags = [...savedTags];
		const nextTags = parseWorkspaceTags(tagsInput);
		updateTags.mutate(
			{ sessionId, tags: nextTags },
			{
				onSuccess: async () => {
					await queryClient.invalidateQueries({ queryKey: orpc.admin.workspace.key() });
					toast.success(m.workspace_tags_saved(), {
						undo: async () => {
							await updateTags.mutateAsync({ sessionId, tags: previousTags });
							await queryClient.invalidateQueries({ queryKey: orpc.admin.workspace.key() });
						},
					});
				},
			},
		);
	};

	const metadata: KeyValueItem[] = [
		...(workspace?.repositoryRoot && !nonCoding
			? [{ id: "repo", label: m.workspace_repo(), value: workspace.repositoryRoot, mono: true }]
			: []),
		...(workspace?.taskId
			? [{ id: "task", label: m.workspace_task(), value: workspace.taskId, mono: true }]
			: []),
	];

	const references = workspaceDetail?.references ?? [];
	const proposals = workspaceDetail?.proposals ?? [];

	return (
		<div className="divide-y divide-border">
			<div className="space-y-4 p-4">
				<section className="space-y-1.5">
					<SectionLabel className="px-0 pt-0">{m.workspace_goal_label()}</SectionLabel>
					<p className="wrap-anywhere text-sm text-ink-soft">
						{workspace?.goal ?? m.workspace_goal_missing()}
					</p>
				</section>

				{metadata.length > 0 ? (
					<div className="border-t border-border pt-2">
						<KeyValue items={metadata} />
					</div>
				) : null}

				<section className="border-t border-border pt-3">
					<Field label={m.workspace_tags()} hint={m.workspace_tags_hint()}>
						<div className="flex items-center gap-2">
							<Input
								value={tagsInput}
								onValueChange={setTagsInput}
								disabled={disconnected || updateTags.isPending}
								className="flex-1"
							/>
							<Button
								size="sm"
								variant="secondary"
								loading={updateTags.isPending}
								disabled={disconnected || updateTags.isPending}
								onClick={saveTags}
							>
								{m.save()}
							</Button>
						</div>
					</Field>
				</section>

				<section className="space-y-2 border-t border-border pt-3">
					<SectionLabel count={references.length} className="px-0 pt-0">
						{m.workspace_inspector_sessions()}
					</SectionLabel>
					{references.length === 0 ? (
						<p className="text-xs text-muted-foreground">{m.workspace_references_empty()}</p>
					) : (
						<ul className="space-y-1">
							{references.map((reference) => (
								<li key={reference.id}>
									<Link
										params={{ sessionId: reference.sessionId }}
										to="/chat/$sessionId"
										className="flex items-center gap-2 rounded-lg px-2 py-1.5 text-sm hover:bg-hover"
									>
										<MessageSquare
											aria-hidden="true"
											className="size-3.5 shrink-0 text-muted-foreground"
										/>
										<span className="min-w-0 flex-1 truncate text-ink">{reference.title}</span>
										<Tag>{reference.kind}</Tag>
									</Link>
								</li>
							))}
						</ul>
					)}
				</section>

				{!nonCoding ? (
					<section className="space-y-2 border-t border-border pt-3">
						<SectionLabel count={proposals.length} className="px-0 pt-0">
							{m.workspace_proposals()}
						</SectionLabel>
						{proposals.length === 0 ? (
							<p className="text-xs text-muted-foreground">{m.workspace_proposals_empty()}</p>
						) : (
							<ul className="space-y-2">
								{proposals.map((proposal) => (
									<li
										key={proposal.id}
										className="space-y-1.5 rounded-lg border border-border bg-card p-3 text-sm"
									>
										<div className="flex items-start justify-between gap-2">
											<span className="min-w-0 font-medium text-ink">{proposal.title}</span>
											<Tag>{proposalStatusLabel(proposal.status)}</Tag>
										</div>
										<div className="flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
											<span className="tabular-nums">
												{m.workspace_proposals_files({ count: proposal.changedFiles.length })}
											</span>
											{proposal.requiresRestart ? (
												<Tag>{m.workspace_proposals_needs_restart()}</Tag>
											) : null}
										</div>
										{(proposal.status === "pending_approval" ||
											proposal.status === "approved") &&
										onApproveMergeProposal ? (
											<div className="space-y-1.5 pt-1">
												<div className="flex flex-wrap items-center gap-2">
													<Button
														size="sm"
														variant="primary"
														disabled={disconnected || isRunning}
														leadingIcon={<GitMerge aria-hidden="true" />}
														onClick={() => onApproveMergeProposal(proposal)}
													>
														{m.workspace_proposals_approve_merge()}
													</Button>
													{proposal.status === "pending_approval" && onRejectProposal ? (
														<Button
															size="sm"
															variant="danger"
															disabled={disconnected}
															onClick={() => onRejectProposal(proposal)}
														>
															{m.workspace_proposals_reject()}
														</Button>
													) : null}
												</div>
												{isRunning ? (
													<p className="text-xs text-muted-foreground">
														{m.workspace_merge_disabled_running()}
													</p>
												) : null}
											</div>
										) : null}
									</li>
								))}
							</ul>
						)}
					</section>
				) : null}
			</div>

			<RelatedTab sessionId={sessionId} />
		</div>
	);
}
