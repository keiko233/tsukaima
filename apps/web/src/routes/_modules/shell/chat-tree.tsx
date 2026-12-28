"use client";

import { useMutation, useQuery } from "@tanstack/react-query";
import { useNavigate, useRouterState } from "@tanstack/react-router";
import {
	Archive,
	ExternalLink,
	MessageCirclePlus,
	MessageSquare,
	Pencil,
	Radio,
	RotateCcw,
	Trash2,
} from "lucide-react";
import { useMemo, useRef, useState } from "react";
import type { ChatSummary, SessionSummary } from "@/lib/api";
import { orpc } from "@/lib/api";
import { useLiveRunningSessions } from "@/lib/tanstack-ai/running-sessions-store";
import { errorMessage, useToast } from "@/lib/toast";
import { useConnection } from "@/lib/use-event-stream";
import { m } from "@/paraglide/messages";
import { Button, EmptyState, ErrorState, Skeleton, Tree } from "@tsukaima/ui";
import {
	DeleteSessionDialog,
	NewChatDialog,
	NewSessionDialog,
	RenameSessionDialog,
	useInvalidateChats,
} from "./chat-tree-dialogs";
import { MultiSessionChatRow, SingleSessionChatRow, type RowAction } from "./chat-tree-row";

export type ChatStatusFilter = "active" | "archived";
export type ChatKindFilter = "all" | "external" | "local";

const CHAT_KINDS = new Set(["private", "group", "webui", "plugin", "task"]);

export function ChatTree({
	statusFilter,
	kindFilter,
	search,
	onClearSearch,
	newChatOpen,
	onNewChatOpenChange,
	onNavigate,
}: {
	readonly statusFilter: ChatStatusFilter;
	readonly kindFilter: ChatKindFilter;
	readonly search: string;
	readonly onClearSearch: () => void;
	readonly newChatOpen: boolean;
	readonly onNewChatOpenChange: (open: boolean) => void;
	readonly onNavigate: () => void;
}) {
	const toast = useToast();
	const navigate = useNavigate();
	const { disconnected } = useConnection();
	const invalidate = useInvalidateChats();
	const runningSessions = useLiveRunningSessions();
	const pathname = useRouterState({ select: (state) => state.location.pathname });
	const activeSessionId = pathname.startsWith("/chat/")
		? (pathname.slice("/chat/".length).split("/")[0] ?? null)
		: null;

	const [expanded, setExpanded] = useState<Set<string>>(() => new Set());
	const [newSessionChat, setNewSessionChat] = useState<ChatSummary | null>(null);
	const [renameTarget, setRenameTarget] = useState<SessionSummary | null>(null);
	const [deleteTarget, setDeleteTarget] = useState<{
		session: SessionSummary;
		isLastSession: boolean;
	} | null>(null);

	// Keep row order frozen while focus is inside the tree (P-CH-05).
	const treeFocusedRef = useRef(false);
	const frozenOrderRef = useRef<string[] | null>(null);

	const chats = useQuery(orpc.admin.chats.list.queryOptions({ input: { status: "all" } }));
	const sessionIds = (chats.data ?? []).flatMap((chat) =>
		chat.sessions.map((session) => session.id),
	);
	const scheduleSummary = useQuery(
		orpc.admin.schedules.summary.queryOptions({
			input: sessionIds.length === 0 ? {} : { sessionIds: sessionIds.slice(0, 100) },
		}),
	);
	const inbox = useQuery({
		...orpc.admin.inbox.list.queryOptions({ input: {} }),
		staleTime: 15_000,
	});

	const scheduleBySession = useMemo(
		() =>
			new Map((scheduleSummary.data?.sessions ?? []).map((entry) => [entry.sessionId, entry])),
		[scheduleSummary.data],
	);
	const waitingSessions = useMemo(() => {
		const set = new Set<string>();
		for (const item of inbox.data?.items ?? []) {
			if (item.context.sessionId) set.add(item.context.sessionId);
		}
		return set;
	}, [inbox.data]);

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

	const archiveOrRestore = (session: SessionSummary, nextStatus: "active" | "archived") => {
		const previousStatus = session.status === "archived" ? "archived" : "active";
		updateSession.mutate(
			{ sessionId: session.id, status: nextStatus },
			{
				onSuccess: async () => {
					await invalidate();
					const title =
						nextStatus === "archived"
							? m.chats_archived_toast({ title: session.title })
							: m.chats_restored_toast({ title: session.title });
					toast.success(title, {
						undo: async () => {
							await updateSession.mutateAsync({
								sessionId: session.id,
								status: previousStatus,
							});
							await invalidate();
						},
					});
				},
			},
		);
	};

	const makeReceiving = (chat: ChatSummary, session: SessionSummary) => {
		const previousReceiving = chat.sessions.find((entry) => entry.isReceiving);
		setReceiving.mutate(
			{ sessionId: session.id },
			{
				onSuccess: async () => {
					await invalidate();
					toast.success(
						m.chats_receiving_toast({ title: session.title }),
						previousReceiving && previousReceiving.id !== session.id
							? {
									undo: async () => {
										await setReceiving.mutateAsync({ sessionId: previousReceiving.id });
										await invalidate();
									},
								}
							: undefined,
					);
				},
			},
		);
	};

	const query = search.trim().toLowerCase();
	const filteredChats = useMemo(() => {
		const list = (chats.data ?? [])
			.filter((chat) => CHAT_KINDS.has(chat.kind))
			.filter((chat) => {
				const isExternal = chat.kind === "private" || chat.kind === "group";
				if (kindFilter === "external" && !isExternal) return false;
				if (kindFilter === "local" && isExternal) return false;
				return true;
			})
			.map((chat) => {
				const chatMatches = query.length === 0 || chat.title.toLowerCase().includes(query);
				const sessions = chat.sessions.filter((session) => {
					if (statusFilter === "active" && session.status !== "active") return false;
					if (statusFilter === "archived" && session.status !== "archived") return false;
					if (chatMatches) return true;
					return (
						session.title.toLowerCase().includes(query) ||
						(session.latestMessage?.contentText.toLowerCase().includes(query) ?? false)
					);
				});
				return { ...chat, sessions };
			})
			.filter((chat) => {
				if (statusFilter === "archived" && chat.status !== "archived") {
					return chat.sessions.some((session) => session.status === "archived");
				}
				if (statusFilter === "active" && chat.status !== "active") return false;
				return chat.sessions.length > 0;
			});

		if (treeFocusedRef.current && frozenOrderRef.current !== null) {
			const orderIndex = new Map(frozenOrderRef.current.map((id, idx) => [id, idx]));
			return list.toSorted((a, b) => {
				const ia = orderIndex.get(a.id) ?? Number.MAX_SAFE_INTEGER;
				const ib = orderIndex.get(b.id) ?? Number.MAX_SAFE_INTEGER;
				return ia - ib;
			});
		}
		return list;
	}, [chats.data, kindFilter, query, statusFilter]);

	const openSession = async (sessionId: string) => {
		onNavigate();
		await navigate({ params: { sessionId }, to: "/chat/$sessionId" });
	};

	const buildSessionActions = (chat: ChatSummary, session: SessionSummary): RowAction[] => {
		const isExternal = chat.kind === "private" || chat.kind === "group";
		const actions: RowAction[] = [
			{
				icon: <ExternalLink aria-hidden="true" />,
				label: m.open_session(),
				onSelect: () => void openSession(session.id),
			},
			{
				icon: <Pencil aria-hidden="true" />,
				label: m.rename(),
				onSelect: () => setRenameTarget(session),
			},
		];
		if (isExternal && !session.isReceiving) {
			actions.push({
				icon: <Radio aria-hidden="true" />,
				label: m.chats_set_receiving(),
				onSelect: () => makeReceiving(chat, session),
			});
		}
		if (session.status === "archived") {
			actions.push({
				icon: <RotateCcw aria-hidden="true" />,
				label: m.restore(),
				onSelect: () => archiveOrRestore(session, "active"),
			});
		} else if (!session.isReceiving) {
			actions.push({
				icon: <Archive aria-hidden="true" />,
				label: m.archive(),
				onSelect: () => archiveOrRestore(session, "archived"),
			});
		} else if (chat.sessions.length > 1) {
			actions.push({
				description: m.command_archive_receiving_hint(),
				disabled: true,
				icon: <Archive aria-hidden="true" />,
				label: m.archive(),
				onSelect: () => {},
			});
		}
		actions.push({
			destructive: true,
			icon: <Trash2 aria-hidden="true" />,
			label: m.delete_session(),
			onSelect: () => setDeleteTarget({ session, isLastSession: chat.sessions.length <= 1 }),
		});
		return actions;
	};

	const expandedIds = useMemo(() => {
		const next = new Set(expanded);
		for (const chat of filteredChats) {
			if (
				chat.sessions.length > 1 &&
				(query.length > 0 || chat.sessions.some((s) => s.id === activeSessionId))
			) {
				next.add(chat.id);
			}
		}
		return Array.from(next);
	}, [activeSessionId, expanded, filteredChats, query]);

	if (chats.isPending) {
		return (
			<div className="min-h-0 flex-1 overflow-y-auto px-3 py-2">
				<Skeleton variant="rows" count={6} />
			</div>
		);
	}
	if (chats.isError) {
		return (
			<ErrorState
				variant="row"
				title={chats.error.message}
				onRetry={() => void chats.refetch()}
			/>
		);
	}

	const hasSearch = query.length > 0;

	return (
		<>
			<div
				className="min-h-0 flex-1 overflow-y-auto px-2 pb-3 max-md:px-0"
				onFocusCapture={() => {
					if (!treeFocusedRef.current) {
						treeFocusedRef.current = true;
						frozenOrderRef.current = filteredChats.map((c) => c.id);
					}
				}}
				onBlurCapture={(event) => {
					if (!event.currentTarget.contains(event.relatedTarget as Node | null)) {
						treeFocusedRef.current = false;
						frozenOrderRef.current = null;
					}
				}}
			>
				{filteredChats.length === 0 ? (
					<EmptyState
						icon={<MessageSquare aria-hidden="true" />}
						title={
							hasSearch
								? m.chats_no_results()
								: statusFilter === "archived"
									? m.chats_archived_empty()
									: m.chats_empty_title()
						}
						description={hasSearch || statusFilter === "archived" ? undefined : m.chats_empty()}
						action={
							hasSearch ? (
								<Button size="sm" variant="secondary" onClick={onClearSearch}>
									{m.chats_clear_search()}
								</Button>
							) : statusFilter === "archived" ? undefined : (
								<Button
									size="sm"
									variant="secondary"
									disabled={disconnected}
									onClick={() => onNewChatOpenChange(true)}
								>
									<MessageCirclePlus aria-hidden="true" className="size-3.5" />
									{m.new_chat()}
								</Button>
							)
						}
					/>
				) : (
					<Tree
						aria-label={m.tab_chats()}
						expanded={expandedIds}
						onExpandedChange={(next) => setExpanded(new Set(next))}
						value={activeSessionId}
						onAction={(value) => {
							const session = filteredChats
								.flatMap((chat) => chat.sessions)
								.find((s) => s.id === value);
							if (session) void openSession(session.id);
						}}
					>
						{filteredChats.map((chat) => {
							const single = chat.sessions.length === 1 ? chat.sessions[0] : undefined;
							if (single !== undefined) {
								return (
									<SingleSessionChatRow
										key={chat.id}
										chat={chat}
										session={single}
										selected={single.id === activeSessionId}
										running={runningSessions.has(single.id)}
										waiting={waitingSessions.has(single.id)}
										disconnected={disconnected}
										scheduleCount={scheduleBySession.get(single.id)}
										actions={buildSessionActions(chat, single)}
										onOpen={() => void openSession(single.id)}
										onNewSession={() => setNewSessionChat(chat)}
									/>
								);
							}
							return (
								<MultiSessionChatRow
									key={chat.id}
									chat={chat}
									activeSessionId={activeSessionId}
									runningSessions={runningSessions}
									waitingSessions={waitingSessions}
									disconnected={disconnected}
									scheduleBySession={scheduleBySession}
									buildSessionActions={buildSessionActions}
									onOpenSession={(id) => void openSession(id)}
									onNewSession={() => setNewSessionChat(chat)}
								/>
							);
						})}
					</Tree>
				)}
			</div>

			<NewChatDialog
				open={newChatOpen}
				onOpenChange={onNewChatOpenChange}
				onCreated={openSession}
			/>
			<NewSessionDialog
				chat={newSessionChat}
				onClose={() => setNewSessionChat(null)}
				onCreated={openSession}
			/>
			<RenameSessionDialog
				session={renameTarget}
				initialTitle={renameTarget?.title ?? ""}
				onClose={() => setRenameTarget(null)}
			/>
			<DeleteSessionDialog
				session={deleteTarget?.session ?? null}
				isLastSession={deleteTarget?.isLastSession ?? false}
				onClose={() => setDeleteTarget(null)}
				onArchiveInstead={
					deleteTarget ? () => archiveOrRestore(deleteTarget.session, "archived") : undefined
				}
				onDeleted={async (deletedId) => {
					if (activeSessionId === deletedId) await navigate({ to: "/" });
				}}
			/>
		</>
	);
}
