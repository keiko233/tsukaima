"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { Code2, Plus } from "lucide-react";
import { useState } from "react";
import {
	Banner,
	Button,
	EmptyState,
	ErrorState,
	PageHeader,
	SegmentedControl,
	Skeleton,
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
import { VoiceCallModal } from "../../(messaging)/_modules/voice-call-modal";
import { useMediaQuery } from "../../_modules/hooks/use-media-query";
import {
	DeleteSessionDialog,
	RenameSessionDialog,
	useInvalidateChats,
} from "../../_modules/shell/chat-tree-dialogs";
import { Inspector, useInspectorToggle } from "../../_modules/shell/inspector-frame";
import { WorkspaceComposer } from "./workspace-composer";
import {
	buildWorkspaceHeaderActions,
	buildWorkspaceHeaderMeta,
	isNonCodingWorkspace,
} from "./workspace-header";
import { WorkspaceInlineDiff } from "./workspace-inline-diff";
import { WorkspacePanel } from "./workspace-panel";
import { WorkspaceTodosList } from "./workspace-progress-tab";
import { WorkspaceTagsDialog } from "./workspace-tags-dialog";

type MobileWorkspaceTab = "process" | "todos";

export function WorkspacePage({ sessionId }: { readonly sessionId: string }) {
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

	const transcript = useSessionTranscript(sessionId);
	const liveBaseline = useLiveBaseline(sessionId);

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
	const backProp = compact
		? { label: m.shell_nav_workspace(), onBack: () => void navigate({ to: "/workspace" }) }
		: undefined;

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
				<PageHeader
					title={m.tab_workspace()}
					{...(backProp ? { back: backProp } : {})}
				/>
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
				<PageHeader
					title={m.tab_workspace()}
					{...(backProp ? { back: backProp } : {})}
				/>
				<div className="grid flex-1 place-items-center p-6">
					<EmptyState
						icon={<Code2 aria-hidden="true" />}
						title={m.session_not_found()}
					/>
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
	const changedFileCount = nonCoding ? undefined : gitStatus.data?.files.length;
	const todos = workspaceDetail?.todos ?? [];
	const doneTodos = todos.filter((todo) => todo.status === "completed").length;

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
								await updateSession.mutateAsync({
									sessionId: detail.id,
									status: previousStatus,
								});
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

	const metaItems = buildWorkspaceHeaderMeta({
		workspace: workspaceDetail?.workspace,
		parentTitle,
		changedFileCount,
		archived,
	});

	const actions = buildWorkspaceHeaderActions({
		active: transcript.active,
		archived,
		voiceCallOpen,
		disconnected,
		inspectorToggle,
		density,
		onAbort: () => transcript.stop(),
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
					{...(backProp ? { back: backProp } : {})}
					actions={actions}
				/>

				{compact ? (
					<div className="shrink-0 border-b border-border px-4 py-2">
						<SegmentedControl
							aria-label={m.workspace_panel_title()}
							fullWidth
							value={mobileTab}
							onValueChange={setMobileTab}
							options={[
								{ value: "process", label: m.workspace_mobile_tab_process() },
								{
									value: "todos",
									label:
										todos.length > 0
											? `${m.workspace_mobile_tab_todos()} ${doneTodos}/${todos.length}`
											: m.workspace_mobile_tab_todos(),
								},
							]}
						/>
					</div>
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
							) : transcript.error !== undefined ? (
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
									sessionGenerating={transcript.sessionGenerating}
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
			</div>

			<Inspector title={m.workspace_panel_title()}>
				<WorkspacePanel
					sessionId={detail.id}
					workspaceDetail={workspaceDetail}
					workspacePending={workspace.isPending}
					workspaceError={workspace.isError ? workspace.error.message : null}
					onRetryWorkspace={() => void workspace.refetch()}
				/>
			</Inspector>

			<RenameSessionDialog
				session={
					renameOpen
						? { id: detail.id, title: workspaceDetail?.workspace.title ?? detail.title }
						: null
				}
				initialTitle={workspaceDetail?.workspace.title ?? detail.title}
				onClose={() => setRenameOpen(false)}
			/>
			<WorkspaceTagsDialog
				open={tagsOpen}
				onOpenChange={setTagsOpen}
				sessionId={detail.id}
				tags={workspaceDetail?.workspace.tags ?? []}
			/>
			<DeleteSessionDialog
				session={
					deleteOpen
						? {
								id: detail.id,
								title: workspaceDetail?.workspace.title ?? detail.title,
								isReceiving: detail.isReceiving,
								status: detail.status,
							}
						: null
				}
				isLastSession
				onClose={() => setDeleteOpen(false)}
				onArchiveInstead={() => archiveOrRestore("archived")}
				onDeleted={async () => {
					await queryClient.invalidateQueries({ queryKey: orpc.admin.workspace.key() });
					await navigate({ to: "/workspace" });
				}}
			/>
			<VoiceCallModal
				conversationId={detail.id}
				open={voiceCallOpen}
				sessionTitle={workspaceDetail?.workspace.title ?? detail.title}
				onClose={() => setVoiceCallOpen(false)}
			/>
		</div>
	);
}

export function WorkspaceEmptyState() {
	const toast = useToast();
	const navigate = useNavigate();
	const queryClient = useQueryClient();
	const { disconnected } = useConnection();
	const createWorkspace = useMutation(
		orpc.admin.workspace.create.mutationOptions({
			onError: (error) =>
				toast.error(m.toast_workspace_create_failed(), { description: errorMessage(error) }),
			onSuccess: async ({ sessionId }) => {
				toast.success(m.toast_workspace_created());
				await queryClient.invalidateQueries({ queryKey: orpc.admin.workspace.key() });
				await navigate({ params: { sessionId }, to: "/workspace/$sessionId" });
			},
		}),
	);

	return (
		<div className="grid h-full place-items-center bg-background px-6">
			<EmptyState
				icon={<Code2 aria-hidden="true" />}
				title={m.workspace_welcome_title()}
				description={m.workspace_welcome_description()}
				action={
					<Button
						size="sm"
						variant="primary"
						loading={createWorkspace.isPending}
						disabled={disconnected || createWorkspace.isPending}
						leadingIcon={<Plus aria-hidden="true" />}
						onClick={() => createWorkspace.mutate({})}
					>
						{m.workspace_new()}
					</Button>
				}
			/>
		</div>
	);
}
