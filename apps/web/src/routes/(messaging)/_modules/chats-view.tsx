"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { MessageCircle } from "lucide-react";
import { useState } from "react";
import { EmptyState, ErrorState, PageHeader, Skeleton } from "@tsukaima/ui";
import { orpc } from "@/lib/api";
import { useLiveBaseline } from "@/lib/live-baseline-store";
import { errorMessage, useToast } from "@/lib/toast";
import { useConnection } from "@/lib/use-event-stream";
import { m } from "@/paraglide/messages";
import { useMediaQuery } from "../../_modules/hooks/use-media-query";
import {
	DeleteSessionDialog,
	RenameSessionDialog,
	useInvalidateChats,
} from "../../_modules/shell/chat-tree-dialogs";
import { Inspector, useInspectorToggle } from "../../_modules/shell/inspector-frame";
import { ChatsBackgroundTasks } from "./chats-background-tasks";
import { ChatsBaselineBanner } from "./chats-baseline-banner";
import { ChatsFooter } from "./chats-footer";
import { buildChatsHeaderActions, buildChatsHeaderMeta } from "./chats-header-actions";
import {
	SessionInspectorSidebar,
	storedInspectorTab,
	type InspectorTab,
} from "./session-inspector-sidebar";
import { Transcript } from "./transcript/transcript";
import { setLedgerDensity, useLedgerDensity } from "./transcript/transcript-density";
import { useSessionTranscript } from "./transcript/use-session-transcript";
import { VoiceCallModal } from "./voice-call-modal";

export function ChatsView({ sessionId }: { readonly sessionId: string }) {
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
	const [deleteOpen, setDeleteOpen] = useState(false);
	const [inspectorTab, setInspectorTab] = useState<InspectorTab>(() => storedInspectorTab("chat"));

	const transcript = useSessionTranscript(sessionId);
	const liveBaseline = useLiveBaseline(sessionId);
	const chats = useQuery(orpc.admin.chats.list.queryOptions({ input: { status: "all" } }));
	const diagnostics = useQuery(orpc.admin.diagnostics.status.queryOptions());
	const detail = transcript.session.data;
	const isGroup = detail?.chat.kind === "group";
	const groups = useQuery({
		...orpc.admin.groups.list.queryOptions(),
		enabled: Boolean(isGroup),
	});

	const updateSession = useMutation(
		orpc.admin.sessions.update.mutationOptions({
			onError: (error) =>
				toast.error(m.toast_session_update_failed(), { description: errorMessage(error) }),
		}),
	);
	const setReceiving = useMutation(
		orpc.admin.sessions.setReceiving.mutationOptions({
			onError: (error) =>
				toast.error(m.toast_receiving_update_failed(), { description: errorMessage(error) }),
		}),
	);
	const abortMutation = useMutation(
		orpc.admin.sessions.abort.mutationOptions({
			onError: (error) =>
				toast.error(m.command_abort_failed(), { description: errorMessage(error) }),
			onSuccess: async (result) => {
				toast.success(
					result.cancelledPendingOutput
						? m.command_abort_done_cancelled()
						: m.command_abort_done(),
				);
				await queryClient.invalidateQueries({
					queryKey: orpc.admin.sessions.contextStats.key({ input: { sessionId } }),
				});
			},
		}),
	);

	const cachedChat = (chats.data ?? []).find((chat) =>
		chat.sessions.some((session) => session.id === sessionId),
	);
	const cachedSession = cachedChat?.sessions.find((session) => session.id === sessionId);

	const backProp = compact
		? { label: m.shell_nav_chats(), onBack: () => void navigate({ to: "/" }) }
		: undefined;

	if (transcript.session.isPending) {
		return (
			<div className="flex h-full min-h-0 flex-col">
				<PageHeader
					title={cachedChat?.title ?? m.loading()}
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
					title={cachedChat?.title ?? m.tab_chats()}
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
					title={m.tab_chats()}
					{...(backProp ? { back: backProp } : {})}
				/>
				<div className="grid flex-1 place-items-center p-6">
					<EmptyState
						icon={<MessageCircle aria-hidden="true" />}
						title={m.session_not_found()}
					/>
				</div>
			</div>
		);
	}

	const isExternal = detail.chat.kind === "private" || detail.chat.kind === "group";
	const externalEligible = isExternal && detail.chat.platformConversationId !== null;
	const channelConnected =
		diagnostics.data?.channels.some(
			(channel) => channel.id === detail.channelId && channel.connected,
		) ?? false;
	const archived = detail.status === "archived";
	const siblings = cachedChat?.sessions ?? [];
	const hasMultipleSessions = siblings.length > 1;
	const matchingGroup = isGroup
		? groups.data?.find(
				(group) =>
					group.channelId === detail.channelId &&
					group.platformConversationId === detail.chat.platformConversationId,
			)
		: undefined;

	const kindMeta =
		detail.chat.kind === "group"
			? matchingGroup?.memberCount !== undefined && matchingGroup.memberCount !== null
				? m.chats_kind_group_count({ count: matchingGroup.memberCount })
				: m.chats_kind_group()
			: detail.chat.kind === "private"
				? m.chats_kind_private()
				: m.chats_kind_local();

	const archiveOrRestore = (nextStatus: "active" | "archived") => {
		const previousStatus = detail.status === "archived" ? "archived" : "active";
		updateSession.mutate(
			{ sessionId: detail.id, status: nextStatus },
			{
				onSuccess: async () => {
					await invalidateChats();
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
								await invalidateChats();
							},
						},
					);
				},
			},
		);
	};

	const makeReceiving = () => {
		const previousReceiving = siblings.find((entry) => entry.isReceiving);
		setReceiving.mutate(
			{ sessionId: detail.id },
			{
				onSuccess: async () => {
					await invalidateChats();
					toast.success(
						m.chats_receiving_toast({ title: detail.title }),
						previousReceiving && previousReceiving.id !== detail.id
							? {
									undo: async () => {
										await setReceiving.mutateAsync({ sessionId: previousReceiving.id });
										await invalidateChats();
									},
								}
							: undefined,
					);
				},
			},
		);
	};

	const metaItems = buildChatsHeaderMeta({
		hasMultipleSessions,
		sessionTitle: detail.title,
		kindMeta,
		externalEligible,
		channelConnected,
		archived,
		hasHarness: detail.harness !== undefined,
		harnessConnection: transcript.harness.connection,
		harnessHint: transcript.harness.statusHint,
	});

	const actions = buildChatsHeaderActions({
		archived,
		isExternal,
		isReceiving: detail.isReceiving,
		voiceCallOpen,
		disconnected,
		inspectorToggle,
		density,
		onOpenVoiceCall: () => setVoiceCallOpen(true),
		onRename: () => setRenameOpen(true),
		onMakeReceiving: makeReceiving,
		onArchive: () => archiveOrRestore("archived"),
		onRestore: () => archiveOrRestore("active"),
		onDensityChange: setLedgerDensity,
		onDelete: () => setDeleteOpen(true),
	});

	return (
		<div className="flex h-full min-h-0 flex-1">
			<div className="flex min-h-0 min-w-0 flex-1 flex-col bg-background">
				<PageHeader
					title={detail.chat.title}
					meta={metaItems}
					{...(backProp ? { back: backProp } : {})}
					actions={actions}
				/>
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
							markdown={!isExternal}
							messages={transcript.messages}
							sessionGenerating={transcript.sessionGenerating}
							isLoading={transcript.isLoading}
							hasOlder={transcript.hasOlder}
							loadingOlder={transcript.loadingOlder}
							olderError={transcript.olderError}
							onLoadOlder={() => void transcript.loadOlder()}
							now={transcript.now}
						/>
					)}
				</div>
				<ChatsBackgroundTasks sessionId={detail.id} />
				<ChatsFooter
					kind={detail.chat.kind}
					externalEligible={externalEligible}
					channelConnected={channelConnected}
					archived={archived}
					active={transcript.active}
					disabled={disconnected}
					onAbort={() => abortMutation.mutate({ sessionId: detail.id })}
					onRestore={() => archiveOrRestore("active")}
				/>
			</div>

			<Inspector title={m.inspector_title()}>
				<SessionInspectorSidebar
					activeTab={inspectorTab}
					isRunning={transcript.active}
					onTabChange={setInspectorTab}
					session={detail}
					surface="chat"
				/>
			</Inspector>

			<RenameSessionDialog
				session={renameOpen ? { id: detail.id, title: detail.title } : null}
				initialTitle={detail.title}
				onClose={() => setRenameOpen(false)}
			/>
			<DeleteSessionDialog
				session={
					deleteOpen
						? (cachedSession ?? {
								id: detail.id,
								title: detail.title,
								isReceiving: detail.isReceiving,
								status: detail.status,
							})
						: null
				}
				isLastSession={siblings.length <= 1}
				onClose={() => setDeleteOpen(false)}
				onArchiveInstead={() => archiveOrRestore("archived")}
				onDeleted={async () => {
					await navigate({ to: "/" });
				}}
			/>
			<VoiceCallModal
				conversationId={detail.id}
				open={voiceCallOpen}
				sessionTitle={detail.title}
				onClose={() => setVoiceCallOpen(false)}
			/>
		</div>
	);
}

export function ChatsEmptyState() {
	return (
		<div className="grid h-full place-items-center bg-background px-6">
			<EmptyState
				icon={<MessageCircle aria-hidden="true" />}
				title={m.welcome_title()}
				description={m.welcome_description()}
			/>
		</div>
	);
}
