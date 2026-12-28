"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import type { ChatSummary, SessionSummary } from "@/lib/api";
import { orpc } from "@/lib/api";
import { errorMessage, useToast } from "@/lib/toast";
import { useConnection } from "@/lib/use-event-stream";
import { m } from "@/paraglide/messages";
import { Button, ConfirmDialog, Dialog, DialogContent, Field, Input } from "@tsukaima/ui";

export function useInvalidateChats() {
	const queryClient = useQueryClient();
	return () =>
		Promise.all([
			queryClient.invalidateQueries({ queryKey: orpc.admin.chats.key() }),
			queryClient.invalidateQueries({ queryKey: orpc.admin.sessions.key() }),
		]);
}

export function NewChatDialog({
	open,
	onOpenChange,
	onCreated,
}: {
	readonly open: boolean;
	readonly onOpenChange: (open: boolean) => void;
	readonly onCreated: (sessionId: string) => void | Promise<void>;
}) {
	const toast = useToast();
	const { disconnected } = useConnection();
	const invalidate = useInvalidateChats();
	const [title, setTitle] = useState("");
	const [sessionTitle, setSessionTitle] = useState("");

	const createChat = useMutation(
		orpc.admin.chats.createLocal.mutationOptions({
			onError: (error) =>
				toast.error(m.toast_chat_create_failed(), { description: errorMessage(error) }),
			onSuccess: async ({ sessionId }) => {
				onOpenChange(false);
				setTitle("");
				setSessionTitle("");
				toast.success(m.toast_chat_created());
				await invalidate();
				await onCreated(sessionId);
			},
		}),
	);

	return (
		<Dialog open={open} onOpenChange={onOpenChange}>
			<DialogContent
				title={m.new_chat_title()}
				description={m.new_chat_description()}
				footer={
					<>
						<Button variant="ghost" size="sm" onClick={() => onOpenChange(false)}>
							{m.cancel()}
						</Button>
						<Button
							variant="primary"
							size="sm"
							loading={createChat.isPending}
							disabled={
								disconnected ||
								createChat.isPending ||
								title.trim().length === 0 ||
								sessionTitle.trim().length === 0
							}
							onClick={() =>
								createChat.mutate({
									sessionTitle: sessionTitle.trim(),
									title: title.trim(),
								})
							}
						>
							{m.create()}
						</Button>
					</>
				}
			>
				<Field label={m.chat_name_label()}>
					<Input value={title} onValueChange={setTitle} autoFocus />
				</Field>
				<Field label={m.session_name_label()}>
					<Input value={sessionTitle} onValueChange={setSessionTitle} />
				</Field>
			</DialogContent>
		</Dialog>
	);
}

export function NewSessionDialog({
	chat,
	onClose,
	onCreated,
}: {
	readonly chat: ChatSummary | null;
	readonly onClose: () => void;
	readonly onCreated: (sessionId: string) => void | Promise<void>;
}) {
	const toast = useToast();
	const { disconnected } = useConnection();
	const invalidate = useInvalidateChats();
	const [sessionTitle, setSessionTitle] = useState("");

	const createSession = useMutation(
		orpc.admin.sessions.create.mutationOptions({
			onError: (error) =>
				toast.error(m.toast_session_create_failed(), { description: errorMessage(error) }),
			onSuccess: async ({ id }) => {
				onClose();
				setSessionTitle("");
				toast.success(m.toast_session_created());
				await invalidate();
				await onCreated(id);
			},
		}),
	);

	return (
		<Dialog
			open={chat !== null}
			onOpenChange={(open) => {
				if (!open) {
					setSessionTitle("");
					onClose();
				}
			}}
		>
			<DialogContent
				title={m.new_session_title()}
				description={m.new_session_description()}
				footer={
					<>
						<Button variant="ghost" size="sm" onClick={onClose}>
							{m.cancel()}
						</Button>
						<Button
							variant="primary"
							size="sm"
							loading={createSession.isPending}
							disabled={disconnected || createSession.isPending || sessionTitle.trim().length === 0}
							onClick={() => {
								if (chat === null) return;
								createSession.mutate({
									chatObjectId: chat.id,
									title: sessionTitle.trim(),
								});
							}}
						>
							{m.create()}
						</Button>
					</>
				}
			>
				<Field label={m.session_name_label()}>
					<Input value={sessionTitle} onValueChange={setSessionTitle} autoFocus />
				</Field>
			</DialogContent>
		</Dialog>
	);
}

export function RenameSessionDialog({
	session,
	initialTitle,
	onClose,
}: {
	readonly session: { readonly id: string; readonly title: string } | null;
	readonly initialTitle: string;
	readonly onClose: () => void;
}) {
	const toast = useToast();
	const { disconnected } = useConnection();
	const invalidate = useInvalidateChats();
	const [title, setTitle] = useState(initialTitle);
	const [lastSessionId, setLastSessionId] = useState<string | null>(null);

	const currentId = session?.id ?? null;
	if (currentId !== lastSessionId) {
		setLastSessionId(currentId);
		setTitle(initialTitle);
	}

	const updateTitle = useMutation(
		orpc.admin.sessions.update.mutationOptions({
			onError: (error) =>
				toast.error(m.toast_session_update_failed(), { description: errorMessage(error) }),
			onSuccess: async (_data, variables) => {
				const previousTitle = session?.title ?? "";
				const targetId = variables.sessionId;
				const nextTitle = variables.title ?? "";
				onClose();
				await invalidate();
				toast.success(m.chats_renamed_toast({ title: nextTitle }), {
					undo: async () => {
						await undoRename.mutateAsync({ sessionId: targetId, title: previousTitle });
					},
				});
			},
		}),
	);

	const undoRename = useMutation(
		orpc.admin.sessions.update.mutationOptions({
			onError: (error) =>
				toast.error(m.chats_undo_failed(), { description: errorMessage(error) }),
			onSuccess: async () => {
				await invalidate();
			},
		}),
	);

	return (
		<Dialog
			open={session !== null}
			onOpenChange={(open) => {
				if (!open) onClose();
			}}
		>
			<DialogContent
				title={m.rename()}
				footer={
					<>
						<Button variant="ghost" size="sm" onClick={onClose}>
							{m.cancel()}
						</Button>
						<Button
							variant="primary"
							size="sm"
							loading={updateTitle.isPending}
							disabled={disconnected || updateTitle.isPending || title.trim().length === 0}
							onClick={() => {
								if (session === null) return;
								updateTitle.mutate({
									sessionId: session.id,
									title: title.trim(),
								});
							}}
						>
							{m.rename()}
						</Button>
					</>
				}
			>
				<Field label={m.session_name_label()}>
					<Input value={title} onValueChange={setTitle} autoFocus />
				</Field>
			</DialogContent>
		</Dialog>
	);
}

export function DeleteSessionDialog({
	session,
	isLastSession,
	onClose,
	onArchiveInstead,
	onDeleted,
}: {
	readonly session: SessionSummary | { readonly id: string; readonly title: string; readonly isReceiving: boolean; readonly status: string } | null;
	readonly isLastSession: boolean;
	readonly onClose: () => void;
	readonly onArchiveInstead?: (() => void) | undefined;
	readonly onDeleted: (sessionId: string) => void | Promise<void>;
}) {
	const toast = useToast();
	const queryClient = useQueryClient();
	const { disconnected } = useConnection();
	const invalidate = useInvalidateChats();
	const sessionId = session?.id ?? "";

	const schedules = useQuery({
		...orpc.admin.schedules.list.queryOptions({ input: { sessionId } }),
		enabled: session !== null,
	});
	const memories = useQuery({
		...orpc.admin.memory.list.queryOptions({ input: { conversationId: sessionId } }),
		enabled: session !== null,
	});

	const deleteSession = useMutation(
		orpc.admin.sessions.delete.mutationOptions({
			onError: (error) =>
				toast.error(m.toast_session_delete_failed(), { description: errorMessage(error) }),
			onSuccess: async (_data, variables) => {
				onClose();
				toast.success(m.toast_session_deleted());
				await Promise.all([
					invalidate(),
					queryClient.invalidateQueries({ queryKey: orpc.admin.groups.key() }),
					queryClient.invalidateQueries({ queryKey: orpc.admin.users.key() }),
					queryClient.invalidateQueries({ queryKey: orpc.admin.schedules.key() }),
					queryClient.invalidateQueries({ queryKey: orpc.admin.memory.key() }),
				]);
				await onDeleted(variables.sessionId);
			},
		}),
	);

	const countsLoading = session !== null && (schedules.isPending || memories.isPending);
	const scheduleCount = schedules.data?.schedules.length ?? 0;
	const memoryCount = memories.data?.length ?? 0;
	const canOfferArchive =
		session !== null &&
		session.status !== "archived" &&
		!(session.isReceiving && !isLastSession) &&
		onArchiveInstead !== undefined;

	const descriptionParts =
		session === null
			? []
			: [
					m.chats_delete_body({ schedules: scheduleCount, memories: memoryCount }),
					...(isLastSession ? [m.chats_delete_last_session()] : []),
					...(session.isReceiving && !isLastSession ? [m.chats_delete_receiving_session()] : []),
				];

	return (
		<ConfirmDialog
			open={session !== null}
			onOpenChange={(open) => {
				if (!open && !deleteSession.isPending) onClose();
			}}
			title={session === null ? "" : m.chats_delete_title({ session: session.title })}
			description={descriptionParts.join(" ")}
			confirmLabel={m.delete_session()}
			loading={deleteSession.isPending}
			confirmDisabled={disconnected || countsLoading}
			{...(canOfferArchive
				? {
						alternative: {
							label: m.chats_delete_archive_instead(),
							onSelect: () => {
								onClose();
								onArchiveInstead();
							},
						},
					}
				: {})}
			onConfirm={() => {
				if (session === null) return;
				deleteSession.mutate({ sessionId: session.id });
			}}
		/>
	);
}
