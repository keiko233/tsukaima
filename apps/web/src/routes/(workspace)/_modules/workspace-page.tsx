"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { Code2, GitPullRequest } from "lucide-react";
import { useState } from "react";
import type { WorkspaceProposalSummary } from "@tsukaima/contracts";
import {
	Banner,
	Button,
	EmptyState,
	ErrorState,
	PageHeader,
	Skeleton,
	type PageHeaderAction,
} from "@tsukaima/ui";
import { orpc } from "@/lib/api";
import { useLiveBaseline } from "@/lib/live-baseline-store";
import { errorMessage, useToast } from "@/lib/toast";
import { useConnection } from "@/lib/use-event-stream";
import { m } from "@/paraglide/messages";
import { ChatsBackgroundTasks } from "../../(messaging)/_modules/chats-background-tasks";
import { ChatsBaselineBanner } from "../../(messaging)/_modules/chats-baseline-banner";
import { Transcript } from "../../(messaging)/_modules/transcript/transcript";
import {
	setLedgerDensity,
	useLedgerDensity,
} from "../../(messaging)/_modules/transcript/transcript-density";
import { useSessionTranscript } from "../../(messaging)/_modules/transcript/use-session-transcript";
import { useMediaQuery } from "../../_modules/hooks/use-media-query";
import { useInvalidateChats } from "../../_modules/shell/chat-tree-dialogs";
import { Inspector, useInspectorToggle } from "../../_modules/shell/inspector-frame";
import { WorkspaceChangesReview } from "./workspace-changes-review";
import { WorkspaceComposer } from "./workspace-composer";
import { WorkspaceDialogs } from "./workspace-dialogs";
import {
	WorkspaceEmptyState,
	WorkspaceMobileTabs,
	type MobileWorkspaceTab,
} from "./workspace-empty-state";
import {
	buildWorkspaceHeaderActions,
	buildWorkspaceHeaderMeta,
	isNonCodingWorkspace,
} from "./workspace-header";
import { WorkspaceInlineDiff } from "./workspace-inline-diff";
import { WorkspacePanel } from "./workspace-panel";
import { WorkspaceTodosList } from "./workspace-progress-tab";
import { useWorkspaceProposalSubmit } from "./workspace-proposal-errors";
import {
	findActionableProposal,
	getWorkspaceSubmitState,
	type ProposalMergeRequest,
} from "./workspace-review-store";

export { WorkspaceEmptyState };

export function WorkspacePage({
	sessionId,
	view,
	selectedFile,
}: {
	readonly sessionId: string;
	readonly view?: "changes" | undefined;
	readonly selectedFile?: string | undefined;
}) {
	const toast = useToast();
	const navigate = useNavigate();
	const queryClient = useQueryClient();
	const compact = useMediaQuery("(max-width: 767px)");
	const { disconnected } = useConnection();
	const invalidateChats = useInvalidateChats();
	const inspectorToggle = useInspectorToggle();
	const density = useLedgerDensity();

	const [voiceCallOpen, setVoiceCallOpen] = useState(false);
	const [renameOpen, setRenameOpen] = useState(false);
	const [tagsOpen, setTagsOpen] = useState(false);
	const [deleteOpen, setDeleteOpen] = useState(false);
	const [mobileTab, setMobileTab] = useState<MobileWorkspaceTab>("process");
	const [modeRequest, setModeRequest] = useState<{ mode: "steer" | "interrupt"; nonce: number }>();
	const [mergeTarget, setMergeTarget] = useState<ProposalMergeRequest | null>(null);
	const [rejectTarget, setRejectTarget] = useState<WorkspaceProposalSummary | null>(null);
	const transcript = useSessionTranscript(sessionId);
	const liveBaseline = useLiveBaseline(sessionId);
	const submitProposal = useWorkspaceProposalSubmit(sessionId, {
		onResolveConflict: async (prompt) => {
			await transcript.send({ mode: "follow-up", text: prompt });
		},
	});

	const workspace = useQuery({
		...orpc.admin.workspace.get.queryOptions({ input: { sessionId } }),
		refetchInterval: 5_000,
	});
	const workspaceDetail = workspace.data;
	const nonCoding = isNonCodingWorkspace(workspaceDetail?.workspace);
	const gitStatus = useQuery({
		...orpc.admin.workspace.git.queryOptions({ input: { sessionId } }),
		enabled: workspaceDetail !== undefined && !nonCoding,
		refetchInterval: nonCoding ? false : 5_000,
	});
	const chats = useQuery(orpc.admin.chats.list.queryOptions({ input: { status: "all" } }));

	const updateSession = useMutation(
		orpc.admin.sessions.update.mutationOptions({
			onError: (error) =>
				toast.error(m.toast_session_update_failed(), { description: errorMessage(error) }),
		}),
	);

	const detail = transcript.session.data;
	const inChangesView = view === "changes" && !nonCoding;
	const openChangesView = (file?: string) => {
		void navigate({
			params: { sessionId },
			search: { view: "changes", ...(file ? { file } : {}) },
			to: "/workspace/$sessionId",
		});
	};
	const closeChangesView = () => {
		void navigate({ params: { sessionId }, search: {}, to: "/workspace/$sessionId" });
	};
	const backProp = compact ? { label: inChangesView ? m.workspace_diff_back() : m.shell_nav_workspace(), onBack: () => (inChangesView ? closeChangesView() : void navigate({ to: "/workspace" })) } : undefined;

	if (transcript.session.isPending) {
		return (
			<div className="flex h-full min-h-0 flex-col">
				<PageHeader
					title={m.loading()}
					{...(backProp ? { back: backProp } : {})}
					actions={[inspectorToggle]}
				/>
				<div className="flex-1 p-6">
					<Skeleton variant="rows" count={6} />
				</div>
			</div>
		);
	}
	if (transcript.session.isError) {
		return (
			<div className="flex h-full min-h-0 flex-col">
				<PageHeader title={m.tab_workspace()} {...(backProp ? { back: backProp } : {})} />
				<div className="grid flex-1 place-items-center p-6">
					<ErrorState
						variant="block"
						title={transcript.session.error.message}
						onRetry={() => void transcript.session.refetch()}
					/>
				</div>
			</div>
		);
	}
	if (!detail) {
		return (
			<div className="flex h-full min-h-0 flex-col">
				<PageHeader title={m.tab_workspace()} {...(backProp ? { back: backProp } : {})} />
				<div className="grid flex-1 place-items-center p-6">
					<EmptyState icon={<Code2 aria-hidden="true" />} title={m.session_not_found()} />
				</div>
			</div>
		);
	}

	const archived = detail.status === "archived";
	const parentSessionId = workspaceDetail?.workspace.parentSessionId ?? null;
	const parentTitle = parentSessionId
		? (chats.data ?? [])
				.flatMap((chat) => chat.sessions)
				.find((item) => item.id === parentSessionId)?.title
		: undefined;
	const changedFileCount = nonCoding
		? undefined
		: (gitStatus.data?.totals?.files ?? gitStatus.data?.files.length);
	const todos = workspaceDetail?.todos ?? [];
	const doneTodos = todos.filter((todo) => todo.status === "completed").length;
	const submitState = getWorkspaceSubmitState({
		changedFileCount: changedFileCount ?? 0,
		currentDiffChecksum: gitStatus.data?.diffChecksum,
		currentFiles: gitStatus.data?.files.map((item) => item.path),
		isRunning: transcript.active,
		workspaceDetail,
	});
	const actionableProposal = nonCoding
		? undefined
		: findActionableProposal(workspaceDetail?.proposals);

	const archiveOrRestore = (nextStatus: "active" | "archived") => {
		const previousStatus = detail.status === "archived" ? "archived" : "active";
		updateSession.mutate(
			{ sessionId: detail.id, status: nextStatus },
			{
				onSuccess: async () => {
					await Promise.all([
						invalidateChats(),
						queryClient.invalidateQueries({ queryKey: orpc.admin.workspace.key() }),
					]);
					toast.success(
						nextStatus === "archived"
							? m.chats_archived_toast({ title: detail.title })
							: m.chats_restored_toast({ title: detail.title }),
						{
							undo: async () => {
								await updateSession.mutateAsync({ sessionId: detail.id, status: previousStatus });
								await Promise.all([
									invalidateChats(),
									queryClient.invalidateQueries({ queryKey: orpc.admin.workspace.key() }),
								]);
							},
						},
					);
				},
			},
		);
	};

	const submitDisabledReason =
		submitState.show && submitState.disabled && submitState.reason === "running"
			? m.workspace_submit_disabled_running()
			: undefined;

	const extraPrimaryActions: PageHeaderAction[] = submitState.show
		? [
				{
					id: "submit-review",
					label: m.workspace_submit_review(),
					icon: <GitPullRequest aria-hidden="true" />,
					primary: true,
					loading: submitProposal.isPending,
					disabled: disconnected || submitState.disabled || submitProposal.isPending,
					...(submitDisabledReason ? { description: submitDisabledReason } : {}),
					onSelect: () => {
						if (!submitState.disabled) submitProposal.submit();
					},
				},
			]
		: [];

	const metaItems = buildWorkspaceHeaderMeta({
		workspace: workspaceDetail?.workspace,
		parentTitle,
		changedFileCount,
		archived,
		compact,
	});
	const actions = buildWorkspaceHeaderActions({
		active: transcript.active,
		stopping: transcript.aborting,
		archived,
		voiceCallOpen,
		disconnected,
		inspectorToggle,
		density,
		extraPrimaryActions,
		onAbort: () => void transcript.stop(),
		onRename: () => setRenameOpen(true),
		onEditTags: () => setTagsOpen(true),
		onOpenVoiceCall: () => setVoiceCallOpen(true),
		onArchive: () => archiveOrRestore("archived"),
		onRestore: () => archiveOrRestore("active"),
		onDensityChange: setLedgerDensity,
		onDelete: () => setDeleteOpen(true),
	});

	return (
		<div className="flex h-full min-h-0 flex-1">
			<div className="flex min-h-0 min-w-0 flex-1 flex-col bg-background">
				<PageHeader
					title={workspaceDetail?.workspace.title ?? detail.title}
					meta={metaItems}
					{...(submitDisabledReason
						? {
								extra: (
									<span className="text-xs text-muted-foreground">{submitDisabledReason}</span>
								),
							}
						: {})}
					{...(backProp ? { back: backProp } : {})}
					actions={actions}
				/>

				{inChangesView ? (
					<WorkspaceChangesReview
						sessionId={detail.id}
						selectedFile={selectedFile}
						onSelectFile={(file) => openChangesView(file)}
						onBack={closeChangesView}
						actionableProposal={actionableProposal}
						isRunning={transcript.active}
						onApproveMerge={(request) => setMergeTarget(request)}
						onSendComments={async (text) => transcript.send({ mode: "follow-up", text })}
					/>
				) : (
					<>
						{compact ? (
							<WorkspaceMobileTabs
								value={mobileTab}
								nonCoding={nonCoding}
								changedFileCount={changedFileCount}
								todoCount={todos.length}
								doneTodos={doneTodos}
								onChange={setMobileTab}
								onOpenChanges={() => openChangesView()}
							/>
						) : null}

						{archived ? (
							<div className="shrink-0 px-6 pt-3 max-md:px-4">
								<Banner
									tone="info"
									variant="block"
									title={m.session_archived_notice()}
									action={
										<Button
											size="sm"
											variant="secondary"
											disabled={disconnected || updateSession.isPending}
											onClick={() => archiveOrRestore("active")}
										>
											{m.workspace_restore_action()}
										</Button>
									}
								/>
							</div>
						) : null}

						{compact && mobileTab === "todos" ? (
							<div className="min-h-0 flex-1 overflow-y-auto p-4">
								<WorkspaceTodosList todos={todos} />
							</div>
						) : (
							<>
								<ChatsBaselineBanner baseline={liveBaseline ?? detail.baseline} />
								<div className="relative min-h-0 flex-1">
									{transcript.isHydrating && transcript.messages.length === 0 ? (
										<div className="p-6">
											<Skeleton variant="rows" count={5} />
										</div>
									) : transcript.error !== undefined && transcript.messages.length === 0 ? (
										<div className="grid h-full place-items-center p-6">
											<ErrorState
												variant="block"
												title={transcript.error.message}
												onRetry={() => void transcript.reload()}
											/>
										</div>
									) : (
										<Transcript
											key={sessionId}
											sessionId={sessionId}
											markdown
											openLatestLedger
											showDensityInOpenLedger
											renderDiffOutput={(diff) => <WorkspaceInlineDiff diff={diff} />}
											messages={transcript.messages}
											sessionGenerating={transcript.active}
											isLoading={transcript.isLoading}
											hasOlder={transcript.hasOlder}
											loadingOlder={transcript.loadingOlder}
											olderError={transcript.olderError}
											onLoadOlder={() => void transcript.loadOlder()}
											onRequestMode={(mode) => setModeRequest({ mode, nonce: Date.now() })}
											now={transcript.now}
										/>
									)}
								</div>
							</>
						)}

						<ChatsBackgroundTasks sessionId={detail.id} />

						{transcript.sendError !== null ||
						(transcript.error !== undefined && transcript.messages.length > 0) ? (
							<div className="shrink-0 px-6 pb-1 max-md:px-3">
								<Banner
									tone="danger"
									variant="block"
									title={m.toast_message_send_failed()}
									action={
										transcript.sendError !== null ? (
											<Button size="sm" variant="ghost" onClick={transcript.clearSendError}>
												{m.close()}
											</Button>
										) : undefined
									}
								>
									{(transcript.sendError ?? transcript.error?.message) !==
									m.toast_message_send_failed()
										? (transcript.sendError ?? transcript.error?.message ?? null)
										: null}
								</Banner>
							</div>
						) : null}

						{archived ? null : (
							<WorkspaceComposer
								key={detail.id}
								sessionId={detail.id}
								isRunning={transcript.active}
								disabled={detail.chat.status !== "active"}
								sending={transcript.sending}
								modeRequest={modeRequest}
								onSend={transcript.send}
							/>
						)}
					</>
				)}
			</div>

			{!inChangesView ? (
				<Inspector title={m.workspace_panel_title()}>
					<WorkspacePanel
						sessionId={detail.id}
						workspaceDetail={workspaceDetail}
						workspacePending={workspace.isPending}
						workspaceError={workspace.isError ? workspace.error.message : null}
						changedFileCount={changedFileCount}
						isRunning={transcript.active}
						onOpenFile={openChangesView}
						onRetryWorkspace={() => void workspace.refetch()}
						onApproveMergeProposal={(proposal) =>
							setMergeTarget({
								proposal,
								targetBranch: workspaceDetail?.targetBranch ?? null,
							})
						}
						onRejectProposal={(proposal) => setRejectTarget(proposal)}
					/>
				</Inspector>
			) : null}

			<WorkspaceDialogs
				detail={detail}
				workspaceDetail={workspaceDetail}
				mergeTarget={mergeTarget}
				rejectTarget={rejectTarget}
				isRunning={transcript.active}
				renameOpen={renameOpen}
				tagsOpen={tagsOpen}
				deleteOpen={deleteOpen}
				voiceCallOpen={voiceCallOpen}
				onCloseMerge={() => setMergeTarget(null)}
				onCloseReject={() => setRejectTarget(null)}
				onCloseRename={() => setRenameOpen(false)}
				onTagsOpenChange={setTagsOpen}
				onCloseDelete={() => setDeleteOpen(false)}
				onArchiveInstead={() => archiveOrRestore("archived")}
				onCloseVoiceCall={() => setVoiceCallOpen(false)}
			/>
		</div>
	);
}
