"use client";

import { Link } from "@tanstack/react-router";
import { CalendarClock, MoreHorizontal, Plus, Radio } from "lucide-react";
import type { ReactNode } from "react";
import type { ChatSummary, SessionSummary } from "@/lib/api";
import { m } from "@/paraglide/messages";
import {
	Avatar,
	IconButton,
	Menu,
	MenuContent,
	MenuItem,
	MenuSeparator,
	MenuTrigger,
	StatusIcon,
	TreeGroup,
	TreeItem,
	TreeItemIndicator,
	TreeItemLabel,
} from "@tsukaima/ui";
import { cn } from "@tsukaima/ui/lib/utils";
import { formatTimestamp, previewText } from "../lib/format";

export interface RowAction {
	readonly destructive?: boolean;
	readonly disabled?: boolean;
	readonly icon: ReactNode;
	readonly label: string;
	readonly onSelect: () => void;
}

export interface ScheduleCount {
	readonly active: number;
}

function RowMenu({
	actions,
	label,
	disabled,
}: {
	readonly actions: readonly RowAction[];
	readonly label: string;
	readonly disabled?: boolean;
}) {
	const regular = actions.filter((action) => !action.destructive);
	const destructive = actions.filter((action) => action.destructive);
	return (
		<Menu>
			<MenuTrigger
				render={
					<IconButton
						label={label}
						size="sm"
						icon={<MoreHorizontal aria-hidden="true" />}
					/>
				}
			/>
			<MenuContent side="bottom" align="end" title={label}>
				{regular.map((action) => (
					<MenuItem
						key={action.label}
						icon={action.icon}
						disabled={Boolean(disabled) || Boolean(action.disabled)}
						onSelect={action.onSelect}
					>
						{action.label}
					</MenuItem>
				))}
				{destructive.length > 0 && regular.length > 0 ? <MenuSeparator /> : null}
				{destructive.map((action) => (
					<MenuItem
						key={action.label}
						destructive
						icon={action.icon}
						disabled={Boolean(disabled) || Boolean(action.disabled)}
						onSelect={action.onSelect}
					>
						{action.label}
					</MenuItem>
				))}
			</MenuContent>
		</Menu>
	);
}

function sessionPreview(session: SessionSummary | undefined): string {
	const message = session?.latestMessage;
	if (!message) return m.messages_empty();
	const text = previewText(message.contentText, "");
	if (text.length === 0) return m.messages_empty();
	const sender =
		message.senderKind === "assistant"
			? m.message_sender_tsukaima()
			: message.senderDisplayName?.trim();
	if (sender && sender.length > 0) {
		return m.chats_preview_sender({ sender, text });
	}
	return text;
}

function StateMark({ waiting, running }: { readonly waiting: boolean; readonly running: boolean }) {
	if (waiting) {
		return <StatusIcon state="wait" size={14} label={m.chats_needs_attention()} />;
	}
	if (running) {
		return <StatusIcon state="run" size={14} label={m.chats_running()} />;
	}
	return null;
}

export function SingleSessionChatRow({
	chat,
	session,
	selected,
	running,
	waiting,
	disconnected,
	scheduleCount,
	actions,
	onOpen,
	onNewSession,
}: {
	readonly chat: ChatSummary;
	readonly session: SessionSummary;
	readonly selected: boolean;
	readonly running: boolean;
	readonly waiting: boolean;
	readonly disconnected: boolean;
	readonly scheduleCount: ScheduleCount | undefined;
	readonly actions: readonly RowAction[];
	readonly onOpen: () => void;
	readonly onNewSession: () => void;
}) {
	const latestTime = session.latestMessage?.occurredAt ?? session.updatedAt;
	return (
		<TreeItem value={session.id} className="group/row relative">
			<div
				className={cn(
					"flex min-h-12 items-center rounded-lg pr-1 transition-colors duration-120 max-md:min-h-18 max-md:rounded-none max-md:border-b max-md:border-border max-md:px-3",
					selected ? "bg-accent-soft" : "hover:bg-hover",
				)}
			>
				<TreeItemLabel
					aria-current={selected ? "page" : undefined}
					className="flex-1 gap-2.5 px-2 py-2 max-md:px-1"
					onClick={onOpen}
				>
					<Avatar
						decorative
						shape={chat.kind === "webui" ? "square" : "circle"}
						name={chat.title}
						size={32}
						className="max-md:size-10"
					/>
					<span className="min-w-0 flex-1">
						<span className="flex items-baseline justify-between gap-2">
							<span className="truncate text-sm font-semibold text-ink max-md:text-base">
								{chat.title}
							</span>
							{latestTime ? (
								<span className="shrink-0 text-xs text-muted-foreground tabular-nums">
									{formatTimestamp(latestTime)}
								</span>
							) : null}
						</span>
						<span className="mt-0.5 flex items-center justify-between gap-2">
							<span className="min-w-0 truncate text-xs text-muted-foreground max-md:text-sm">
								{sessionPreview(session)}
							</span>
							<span className="flex shrink-0 items-center gap-1">
								{scheduleCount !== undefined && scheduleCount.active > 0 ? (
									<span
										aria-label={m.chats_schedules_count({ count: scheduleCount.active })}
										className="inline-flex items-center gap-0.5 text-xs text-muted-foreground tabular-nums"
									>
										<CalendarClock aria-hidden="true" className="size-3" />
										{scheduleCount.active}
									</span>
								) : null}
								<StateMark waiting={waiting} running={running} />
							</span>
						</span>
					</span>
				</TreeItemLabel>
				<span className="shrink-0 opacity-0 transition-opacity group-hover/row:opacity-100 focus-within:opacity-100 max-md:opacity-100">
					<RowMenu
						disabled={disconnected}
						label={m.chats_session_menu({ item: session.title })}
						actions={[
							{
								icon: <Plus aria-hidden="true" />,
								label: m.new_session(),
								onSelect: onNewSession,
							},
							...actions,
						]}
					/>
				</span>
			</div>
		</TreeItem>
	);
}

export function MultiSessionChatRow({
	chat,
	activeSessionId,
	runningSessions,
	waitingSessions,
	disconnected,
	scheduleBySession,
	buildSessionActions,
	onOpenSession,
	onNewSession,
}: {
	readonly chat: ChatSummary;
	readonly activeSessionId: string | null;
	readonly runningSessions: ReadonlySet<string>;
	readonly waitingSessions: ReadonlySet<string>;
	readonly disconnected: boolean;
	readonly scheduleBySession: ReadonlyMap<string, ScheduleCount>;
	readonly buildSessionActions: (chat: ChatSummary, session: SessionSummary) => readonly RowAction[];
	readonly onOpenSession: (sessionId: string) => void;
	readonly onNewSession: () => void;
}) {
	const latest = chat.sessions
		.map((s) => s.latestMessage)
		.filter((msg) => msg !== null)
		.toSorted((a, b) => b.occurredAt.localeCompare(a.occurredAt))[0];
	const anyRunning = chat.sessions.some((s) => runningSessions.has(s.id));
	const anyWaiting = chat.sessions.some((s) => waitingSessions.has(s.id));
	const isExternal = chat.kind === "private" || chat.kind === "group";

	return (
		<TreeItem value={chat.id} className="group/chat">
			<div className="flex min-h-12 items-center rounded-lg pr-1 transition-colors duration-120 hover:bg-hover max-md:min-h-18 max-md:rounded-none max-md:border-b max-md:border-border max-md:px-3">
				<TreeItemLabel className="flex-1 gap-2.5 px-2 py-2 max-md:px-1">
					<Avatar
						decorative
						shape={chat.kind === "webui" ? "square" : "circle"}
						name={chat.title}
						size={32}
						className="max-md:size-10"
					/>
					<span className="min-w-0 flex-1">
						<span className="flex items-baseline justify-between gap-2">
							<span className="flex min-w-0 items-center gap-1">
								<TreeItemIndicator className="size-3.5" />
								<span className="truncate text-sm font-semibold text-ink max-md:text-base">
									{chat.title}
								</span>
							</span>
							{latest ? (
								<span className="shrink-0 text-xs text-muted-foreground tabular-nums">
									{formatTimestamp(latest.occurredAt)}
								</span>
							) : null}
						</span>
						<span className="mt-0.5 flex items-center justify-between gap-2">
							<span className="min-w-0 truncate text-xs text-muted-foreground max-md:text-sm">
								{latest ? previewText(latest.contentText, m.messages_empty()) : m.messages_empty()}
							</span>
							<span className="flex shrink-0 items-center gap-1">
								<StateMark waiting={anyWaiting} running={anyRunning} />
							</span>
						</span>
					</span>
				</TreeItemLabel>
				<span className="shrink-0 opacity-0 transition-opacity group-hover/chat:opacity-100 focus-within:opacity-100 max-md:opacity-100">
					<RowMenu
						disabled={disconnected}
						label={m.chats_session_menu({ item: chat.title })}
						actions={[
							{
								icon: <Plus aria-hidden="true" />,
								label: m.new_session(),
								onSelect: onNewSession,
							},
						]}
					/>
				</span>
			</div>
			<TreeGroup className="ms-8 mt-0.5 gap-0.5 border-s border-border ps-2 max-md:ms-12">
				{chat.sessions.map((session) => {
					const active = session.id === activeSessionId;
					const linked = scheduleBySession.get(session.id);
					const time = session.latestMessage?.occurredAt ?? session.updatedAt;
					return (
						<TreeItem key={session.id} value={session.id} className="group/session">
							<div
								className={cn(
									"flex min-h-9 items-center rounded-lg pr-0.5 transition-colors duration-120 max-md:min-h-11",
									active ? "bg-accent-soft" : "hover:bg-hover",
								)}
							>
								<TreeItemLabel
									aria-current={active ? "page" : undefined}
									className="flex-1 gap-1.5 px-2 py-1.5"
									onClick={() => onOpenSession(session.id)}
								>
									<span
										className={cn(
											"min-w-0 flex-1 truncate text-sm",
											active ? "font-medium text-accent-ink" : "text-ink-soft",
										)}
									>
										{session.title}
									</span>
									{isExternal && session.isReceiving ? (
										<span className="inline-flex shrink-0 items-center gap-0.5 text-xs text-muted-foreground">
											<Radio aria-hidden="true" className="size-3" />
											<span>{m.chats_receiving_badge()}</span>
										</span>
									) : linked !== undefined && linked.active > 0 ? (
										<Link
											aria-label={m.chats_schedules_count({ count: linked.active })}
											onClick={(event) => event.stopPropagation()}
											search={{ sessionId: session.id }}
											to="/tasks"
											className="inline-flex shrink-0 items-center gap-0.5 text-xs text-muted-foreground hover:text-ink tabular-nums"
										>
											<CalendarClock aria-hidden="true" className="size-3" />
											{linked.active}
										</Link>
									) : (
										<span className="shrink-0 text-xs text-muted-foreground tabular-nums">
											{formatTimestamp(time)}
										</span>
									)}
									<StateMark
										waiting={waitingSessions.has(session.id)}
										running={runningSessions.has(session.id)}
									/>
								</TreeItemLabel>
								<span className="shrink-0 opacity-0 transition-opacity group-hover/session:opacity-100 focus-within:opacity-100 max-md:opacity-100">
									<RowMenu
										disabled={disconnected}
										label={m.chats_session_menu({ item: session.title })}
										actions={buildSessionActions(chat, session)}
									/>
								</span>
							</div>
						</TreeItem>
					);
				})}
			</TreeGroup>
		</TreeItem>
	);
}
