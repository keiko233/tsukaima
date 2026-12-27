"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Field } from "@tsukaima/ui";
import { Link, useNavigate, useRouterState } from "@tanstack/react-router";
import {
	Archive,
	CalendarClock,
	CircleDot,
	ExternalLink,
	MessageCirclePlus,
	MoreHorizontal,
	Pencil,
	Plus,
	RotateCcw,
	Trash2,
	MessageSquare,
} from "lucide-react";
import { useState, type ReactNode } from "react";
import { Button } from "@tsukaima/ui/components/button";
import { Input } from "@tsukaima/ui/components/input";
import {
	MorphPopover,
	MorphPopoverContent,
	MorphPopoverTrigger,
} from "@tsukaima/ui/components/motion/popover-morph";
import { orpc, type ChatSummary, type SessionSummary } from "@/lib/api";
import { errorMessage, useToast } from "@/lib/toast";
import { cn } from "@tsukaima/ui/lib/utils";
import { m } from "@/paraglide/messages";
import { formatTimestamp, previewText } from "../lib/format";
import { Modal, ModalActions } from "../ui/modal";
import { Avatar, EmptyState, ErrorState } from "@tsukaima/ui";

type ChatFilter = "active" | "archived" | "all";

function MenuAction({
	destructive = false,
	icon: Icon,
	label,
	onSelect,
}: {
	destructive?: boolean;
	icon: ReactNode;
	label: string;
	onSelect: () => void;
}) {
	return (
		<button
			type="button"
			onClick={onSelect}
			className={cn(
				"flex h-7 w-full items-center gap-2 rounded-md px-2 text-left text-xs outline-none transition-colors focus-visible:ring-2 focus-visible:ring-ring",
				destructive
					? "text-destructive hover:bg-destructive-soft focus-visible:bg-destructive-soft"
					: "text-ink hover:bg-hover focus-visible:bg-hover",
			)}
		>
			<span
				aria-hidden="true"
				className={cn(
					"grid size-4 place-items-center [&_svg]:size-3.5",
					destructive ? "text-destructive" : "text-muted-foreground",
				)}
			>
				{Icon}
			</span>
			<span className="min-w-0 truncate">{label}</span>
		</button>
	);
}

function RowActions({
	actions,
	label,
}: {
	actions: readonly {
		destructive?: boolean;
		icon: ReactNode;
		label: string;
		onSelect: () => void;
	}[];
	label: string;
}) {
	const [open, setOpen] = useState(false);
	return (
		<MorphPopover open={open} onOpenChange={setOpen}>
			<MorphPopoverTrigger>
				<button
					type="button"
					aria-label={label}
					className="grid size-6 shrink-0 place-items-center rounded-md text-muted-foreground outline-none transition-colors hover:bg-line2 hover:text-ink focus-visible:ring-2 focus-visible:ring-ring"
				>
					<MoreHorizontal className="size-3.5" />
				</button>
			</MorphPopoverTrigger>
			<MorphPopoverContent
				side="bottom"
				align="end"
				sideOffset={6}
				radius={12}
				className="w-52 p-1.5"
			>
				{actions.map((action) => (
					<MenuAction
						key={action.label}
						destructive={action.destructive ?? false}
						icon={action.icon}
						label={action.label}
						onSelect={() => {
							setOpen(false);
							action.onSelect();
						}}
					/>
				))}
			</MorphPopoverContent>
		</MorphPopover>
	);
}

export function ChatTree({
	filter,
	onNavigate,
	search,
}: {
	filter: ChatFilter;
	onNavigate: () => void;
	search: string;
}) {
	const toast = useToast();
	const queryClient = useQueryClient();
	const navigate = useNavigate();
	const pathname = useRouterState({ select: (state) => state.location.pathname });
	const activeSessionId = pathname.startsWith("/chat/") ? pathname.slice("/chat/".length) : null;
	// Groups start collapsed; the active chat is expanded on demand below, so a long chat list
	// stays one row per conversation instead of two.
	const [expanded, setExpanded] = useState<Set<string>>(new Set());
	const [newChatOpen, setNewChatOpen] = useState(false);
	const [newChatTitle, setNewChatTitle] = useState("");
	const [newChatSessionTitle, setNewChatSessionTitle] = useState("");
	const [newSessionChat, setNewSessionChat] = useState<ChatSummary | null>(null);
	const [newSessionTitle, setNewSessionTitle] = useState("");
	const [renameSession, setRenameSession] = useState<SessionSummary | null>(null);
	const [renameTitle, setRenameTitle] = useState("");
	const [deleteTarget, setDeleteTarget] = useState<SessionSummary | null>(null);

	const chats = useQuery(orpc.admin.chats.list.queryOptions({ input: { status: "all" } }));
	const sessionIds = (chats.data ?? []).flatMap((chat) =>
		chat.sessions.map((session) => session.id),
	);
	const scheduleSummary = useQuery(
		orpc.admin.schedules.summary.queryOptions({
			input: sessionIds.length === 0 ? {} : { sessionIds: sessionIds.slice(0, 100) },
		}),
	);
	const scheduleBySession = new Map(
		(scheduleSummary.data?.sessions ?? []).map((entry) => [entry.sessionId, entry]),
	);

	const invalidate = async () => {
		await Promise.all([
			queryClient.invalidateQueries({ queryKey: orpc.admin.chats.key() }),
			queryClient.invalidateQueries({ queryKey: orpc.admin.sessions.key() }),
		]);
	};

	const createChat = useMutation(
		orpc.admin.chats.createLocal.mutationOptions({
			onError: (error) =>
				toast.error(m.toast_chat_create_failed(), { description: errorMessage(error) }),
			onSuccess: async ({ sessionId }) => {
				setNewChatOpen(false);
				setNewChatTitle("");
				setNewChatSessionTitle("");
				toast.success(m.toast_chat_created());
				await invalidate();
				onNavigate();
				await navigate({ params: { sessionId }, to: "/chat/$sessionId" });
			},
		}),
	);
	const createSession = useMutation(
		orpc.admin.sessions.create.mutationOptions({
			onError: (error) =>
				toast.error(m.toast_session_create_failed(), { description: errorMessage(error) }),
			onSuccess: async ({ id }) => {
				setNewSessionChat(null);
				setNewSessionTitle("");
				toast.success(m.toast_session_created());
				await invalidate();
				onNavigate();
				await navigate({ params: { sessionId: id }, to: "/chat/$sessionId" });
			},
		}),
	);
	const updateSession = useMutation(
		orpc.admin.sessions.update.mutationOptions({
			onError: (error) =>
				toast.error(m.toast_session_update_failed(), { description: errorMessage(error) }),
			onSuccess: async (_, variables) => {
				setRenameSession(null);
				if (variables.title !== undefined) toast.success(m.toast_session_renamed());
				else if (variables.status === "archived") toast.success(m.toast_session_archived());
				else if (variables.status === "active") toast.success(m.toast_session_restored());
				await invalidate();
			},
		}),
	);
	const setReceiving = useMutation(
		orpc.admin.sessions.setReceiving.mutationOptions({
			onError: (error) =>
				toast.error(m.toast_receiving_update_failed(), { description: errorMessage(error) }),
			onSuccess: async () => {
				toast.success(m.toast_receiving_updated());
				await invalidate();
			},
		}),
	);
	const deleteSession = useMutation(
		orpc.admin.sessions.delete.mutationOptions({
			onError: (error) =>
				toast.error(m.toast_session_delete_failed(), { description: errorMessage(error) }),
			onSuccess: async (_, variables) => {
				setDeleteTarget(null);
				toast.success(m.toast_session_deleted());
				await Promise.all([
					invalidate(),
					queryClient.invalidateQueries({ queryKey: orpc.admin.groups.key() }),
					queryClient.invalidateQueries({ queryKey: orpc.admin.users.key() }),
					queryClient.invalidateQueries({ queryKey: orpc.admin.schedules.key() }),
				]);
				if (activeSessionId === variables.sessionId) {
					await navigate({ to: "/" });
				}
			},
		}),
	);

	const query = search.trim().toLowerCase();
	const visibleChats = (chats.data ?? [])
		.map((chat) => {
			const chatMatches = query.length === 0 || chat.title.toLowerCase().includes(query);
			const sessions = chat.sessions.filter((session) => {
				if (filter === "active" && session.status !== "active") return false;
				if (filter === "archived" && session.status !== "archived") return false;
				if (chatMatches) return true;
				return (
					session.title.toLowerCase().includes(query) ||
					(session.latestMessage?.contentText.toLowerCase().includes(query) ?? false)
				);
			});
			return { ...chat, sessions };
		})
		.filter((chat) => {
			if (filter === "archived" && chat.status !== "archived") {
				return chat.sessions.some((session) => session.status === "archived");
			}
			if (filter === "active" && chat.status !== "active") return false;
			return chat.sessions.length > 0;
		});

	const toggleExpanded = (chatId: string) => {
		setExpanded((current) => {
			const next = new Set(current);
			if (next.has(chatId)) next.delete(chatId);
			else next.add(chatId);
			return next;
		});
	};

	const openSession = async (sessionId: string) => {
		onNavigate();
		await navigate({ params: { sessionId }, to: "/chat/$sessionId" });
	};

	const openSessionMenu = (chat: ChatSummary, session: SessionSummary) => {
		const actions: {
			destructive?: boolean;
			icon: ReactNode;
			label: string;
			onSelect: () => void;
		}[] = [
			{
				icon: <ExternalLink />,
				label: m.open_session(),
				onSelect: () => void openSession(session.id),
			},
			{
				icon: <Pencil />,
				label: m.rename(),
				onSelect: () => {
					setRenameSession(session);
					setRenameTitle(session.title);
				},
			},
		];
		if ((chat.kind === "private" || chat.kind === "group") && !session.isReceiving) {
			actions.push({
				icon: <CircleDot />,
				label: m.set_receiving(),
				onSelect: () => setReceiving.mutate({ sessionId: session.id }),
			});
		}
		if (!session.isReceiving) {
			actions.push(
				session.status === "archived"
					? {
							icon: <RotateCcw />,
							label: m.restore(),
							onSelect: () => updateSession.mutate({ sessionId: session.id, status: "active" }),
						}
					: {
							icon: <Archive />,
							label: m.archive(),
							onSelect: () => updateSession.mutate({ sessionId: session.id, status: "archived" }),
						},
			);
		}
		actions.push({
			destructive: true,
			icon: <Trash2 />,
			label: m.delete_session(),
			onSelect: () => setDeleteTarget(session),
		});
		return <RowActions label={m.session_actions({ item: session.title })} actions={actions} />;
	};

	if (chats.isPending) {
		return <div className="px-3 py-4 text-xs text-muted-foreground">{m.loading()}</div>;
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
	return (
		<>
			<div className="flex items-center justify-between px-3 pb-1">
				<span className="text-base font-semibold">{m.tab_chats()}</span>
				<Button variant="ghost" size="sm" onClick={() => setNewChatOpen(true)} className="h-7 gap-1 rounded-lg px-2 text-xs">
					<Plus className="size-3.5" />
					{m.new_chat()}
				</Button>
			</div>
			<div
				role="tree"
				aria-label={m.tab_chats()}
				className="min-h-0 flex-1 overflow-y-auto px-2 pb-3"
			>
				{visibleChats.length === 0 ? (
					<EmptyState
						action={
							<Button size="sm" variant="secondary" onClick={() => setNewChatOpen(true)}>
								<MessageCirclePlus className="size-3.5" />
								{m.new_chat()}
							</Button>
						}
						description={query.length > 0 ? m.chats_no_results() : m.chats_empty()}
						icon={<MessageSquare />}
						title={query.length > 0 ? m.chats_no_results() : m.chats_empty_title()}
					/>
				) : (
					visibleChats.map((chat) => {
						const expandedNow =
							query.length > 0 ||
							expanded.has(chat.id) ||
							chat.sessions.some((session) => session.id === activeSessionId);
						const latest = chat.sessions
							.map((session) => session.latestMessage)
							.filter((message) => message !== null)
							.toSorted((left, right) => right.occurredAt.localeCompare(left.occurredAt))[0];
						return (
							<div key={chat.id} role="treeitem" aria-expanded={expandedNow} className="mb-0.5">
								<div className="group flex min-h-12 items-center rounded-lg pr-0.5 transition-colors hover:bg-hover">
									<button
										type="button"
										onClick={() => toggleExpanded(chat.id)}
										className="flex min-w-0 flex-1 items-center gap-2.5 rounded-lg px-2 py-1.5 text-left outline-none focus-visible:ring-2 focus-visible:ring-ring"
									>
										<Avatar
											decorative
											shape={chat.kind === "webui" ? "square" : "circle"}
											name={chat.title}
										/>
										<span className="min-w-0 flex-1">
											<span className="flex items-baseline justify-between gap-2">
												<span className="truncate text-sm font-medium">{chat.title}</span>
												{latest === undefined ? null : (
													<span className="shrink-0 font-mono text-xs text-muted-foreground tabular-nums">
														{formatTimestamp(latest.occurredAt)}
													</span>
												)}
											</span>
											{previewText(latest?.contentText, "").length === 0 ? null : (
												<span className="block truncate text-xs text-muted-foreground">
													{previewText(latest?.contentText, "")}
												</span>
											)}
										</span>
									</button>
									<button
										type="button"
										aria-label={m.new_session()}
										title={m.new_session()}
										onClick={() => {
											setNewSessionChat(chat);
											setNewSessionTitle("");
										}}
										className="grid size-6 shrink-0 place-items-center rounded-lg text-muted-foreground opacity-0 outline-none transition-[color,background-color,opacity] hover:bg-line2 hover:text-ink focus-visible:opacity-100 focus-visible:ring-2 focus-visible:ring-ring group-hover:opacity-100 max-sm:opacity-100"
									>
										<Plus className="size-3.5" />
									</button>
								</div>
								{expandedNow ? (
									<div
										role="group"
										className="ml-6 pl-1"
									>
										{chat.sessions.map((session) => {
											const active = activeSessionId === session.id;
											const message = session.latestMessage;
											const linked = scheduleBySession.get(session.id);
											return (
												<div
													key={session.id}
													className={cn(
														"group/session flex min-h-10 items-center rounded-lg pr-0.5 transition-colors",
														active ? "bg-line2 text-ink" : "text-ink hover:bg-hover",
													)}
												>
													<button
														type="button"
														onClick={() => void openSession(session.id)}
														aria-current={active ? "page" : undefined}
														className="flex min-w-0 flex-1 items-center gap-1.5 rounded-lg px-2 py-1 text-left outline-none focus-visible:ring-2 focus-visible:ring-ring"
													>
														<span className="min-w-0 flex-1">
															<span className="flex min-w-0 items-baseline gap-1.5">
																<span className="truncate text-sm font-medium">
																	{session.title}
																</span>
																{linked !== undefined && linked.active > 0 ? (
																	<Link
																		aria-label={m.tasks_linked_badge({ count: linked.active })}
																		className="inline-flex shrink-0 items-center gap-0.5 self-center font-mono text-xs text-muted-foreground hover:text-ink"
																		onClick={(event) => event.stopPropagation()}
																		params={{ sessionId: session.id }}
																		search={{ sessionId: session.id }}
																		to="/tasks"
																	>
																		<CalendarClock className="size-3" />
																		{linked.active}
																	</Link>
																) : null}
																<span className="ml-auto shrink-0 font-mono text-xs text-muted-foreground">
																	{formatTimestamp(message?.occurredAt ?? session.updatedAt)}
																</span>
															</span>
															<span className="block truncate text-xs text-muted-foreground">
																{previewText(message?.contentText, m.messages_empty())}
															</span>
														</span>
													</button>
													<span className="opacity-0 transition-opacity group-hover/session:opacity-100 focus-within:opacity-100 max-sm:opacity-100">
														{openSessionMenu(chat, session)}
													</span>
												</div>
											);
										})}
									</div>
								) : null}
							</div>
						);
					})
				)}
			</div>

			<Modal
				open={newChatOpen}
				onOpenChange={setNewChatOpen}
				title={m.new_chat_title()}
				description={m.new_chat_description()}
			>
				<div className="space-y-3">
					<Field label={m.chat_name_label()}>
						<Input value={newChatTitle} onValueChange={setNewChatTitle} autoFocus />
					</Field>
					<Field label={m.session_name_label()}>
						<Input value={newChatSessionTitle} onValueChange={setNewChatSessionTitle} />
					</Field>
				</div>
				<ModalActions>
					<Button variant="ghost" size="sm" onClick={() => setNewChatOpen(false)}>
						{m.cancel()}
					</Button>
					<Button variant="primary" size="sm" disabled={
							createChat.isPending ||
							newChatTitle.trim().length === 0 ||
							newChatSessionTitle.trim().length === 0
						} onClick={() =>
							createChat.mutate({
								sessionTitle: newChatSessionTitle.trim(),
								title: newChatTitle.trim(),
							})
						}>
						{m.create()}
					</Button>
				</ModalActions>
			</Modal>

			<Modal
				open={newSessionChat !== null}
				onOpenChange={(open) => {
					if (!open) setNewSessionChat(null);
				}}
				title={m.new_session_title()}
				description={m.new_session_description()}
			>
				<Field label={m.session_name_label()}>
					<Input value={newSessionTitle} onValueChange={setNewSessionTitle} autoFocus />
				</Field>
				<ModalActions>
					<Button variant="ghost" size="sm" onClick={() => setNewSessionChat(null)}>
						{m.cancel()}
					</Button>
					<Button variant="primary" size="sm" disabled={createSession.isPending || newSessionTitle.trim().length === 0} onClick={() => {
							if (newSessionChat === null) return;
							createSession.mutate({
								chatObjectId: newSessionChat.id,
								title: newSessionTitle.trim(),
							});
						}}>
						{m.create()}
					</Button>
				</ModalActions>
			</Modal>

			<Modal
				open={renameSession !== null}
				onOpenChange={(open) => {
					if (!open) setRenameSession(null);
				}}
				title={m.rename()}
			>
				<Field label={m.session_name_label()}>
					<Input value={renameTitle} onValueChange={setRenameTitle} autoFocus />
				</Field>
				<ModalActions>
					<Button variant="ghost" size="sm" onClick={() => setRenameSession(null)}>
						{m.cancel()}
					</Button>
					<Button variant="primary" size="sm" disabled={updateSession.isPending || renameTitle.trim().length === 0} onClick={() => {
							if (renameSession === null) return;
							updateSession.mutate({
								sessionId: renameSession.id,
								title: renameTitle.trim(),
							});
						}}>
						{m.rename()}
					</Button>
				</ModalActions>
			</Modal>

			<Modal
				open={deleteTarget !== null}
				onOpenChange={(open) => {
					if (!open && !deleteSession.isPending) setDeleteTarget(null);
				}}
				title={m.delete_session_title()}
				description={
					deleteTarget === null
						? undefined
						: m.delete_session_description({ item: deleteTarget.title })
				}
			>
				<ModalActions>
					<Button variant="ghost" size="sm" disabled={deleteSession.isPending} onClick={() => setDeleteTarget(null)}>
						{m.cancel()}
					</Button>
					<Button variant="danger" size="sm" disabled={deleteSession.isPending || deleteTarget === null} onClick={() => {
							if (deleteTarget === null) return;
							deleteSession.mutate({ sessionId: deleteTarget.id });
						}}>
						{deleteSession.isPending
							? m.delete_session_running()
							: m.delete_session_confirm_action()}
					</Button>
				</ModalActions>
			</Modal>
		</>
	);
}
