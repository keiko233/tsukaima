"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import {
	Archive,
	Brain,
	Pencil,
	Radio,
	RotateCcw,
	Sparkles,
	Trash2,
} from "lucide-react";
import { useState } from "react";
import {
	Button,
	ConfirmDialog,
	Dialog,
	DialogContent,
	Field,
	SectionLabel,
	Textarea,
} from "@tsukaima/ui";
import { orpc } from "@/lib/api";
import { errorMessage, useToast } from "@/lib/toast";
import { useConnection } from "@/lib/use-event-stream";
import { m } from "@/paraglide/messages";
import {
	DeleteSessionDialog,
	RenameSessionDialog,
	useInvalidateChats,
} from "../../../_modules/shell/chat-tree-dialogs";

export function SessionActions({ sessionId }: { readonly sessionId: string }) {
	const toast = useToast();
	const navigate = useNavigate();
	const queryClient = useQueryClient();
	const { disconnected } = useConnection();
	const invalidateChats = useInvalidateChats();

	const session = useQuery(orpc.admin.sessions.get.queryOptions({ input: { sessionId } }));
	const chats = useQuery(orpc.admin.chats.list.queryOptions({ input: { status: "all" } }));

	const [compactOpen, setCompactOpen] = useState(false);
	const [compactInstructions, setCompactInstructions] = useState("");
	const [resetOpen, setResetOpen] = useState(false);
	const [handoff, setHandoff] = useState("");
	const [renameOpen, setRenameOpen] = useState(false);
	const [deleteOpen, setDeleteOpen] = useState(false);

	const detail = session.data;
	const cachedChat = (chats.data ?? []).find((chat) =>
		chat.sessions.some((item) => item.id === sessionId),
	);
	const cachedSession = cachedChat?.sessions.find((item) => item.id === sessionId);
	const siblings = cachedChat?.sessions ?? [];

	const compactMutation = useMutation(
		orpc.admin.sessions.compact.mutationOptions({
			onError: (error) =>
				toast.error(m.command_compact_failed(), { description: errorMessage(error) }),
			onSuccess: async (result) => {
				setCompactOpen(false);
				setCompactInstructions("");
				if (result.compacted) toast.success(m.command_compact_done());
				else toast.info(m.command_compact_noop());
				await Promise.all([
					queryClient.invalidateQueries({
						queryKey: orpc.admin.sessions.contextStats.key({ input: { sessionId } }),
					}),
					queryClient.invalidateQueries({
						queryKey: orpc.admin.sessions.messages.key({ input: { sessionId } }),
					}),
				]);
			},
		}),
	);

	const compactMemories = useMutation(
		orpc.admin.memory.compact.mutationOptions({
			onError: (error) =>
				toast.error(m.command_memory_compact_failed(), { description: errorMessage(error) }),
			onSuccess: async (result) => {
				if (result.created) toast.success(m.command_memory_compact_done());
				else toast.info(m.command_memory_compact_noop());
				await Promise.all([
					queryClient.invalidateQueries({
						queryKey: orpc.admin.sessions.contextStats.key({ input: { sessionId } }),
					}),
					queryClient.invalidateQueries({ queryKey: orpc.admin.memory.key() }),
				]);
			},
		}),
	);

	const resetContext = useMutation(
		orpc.admin.sessions.resetContext.mutationOptions({
			onError: (error) =>
				toast.error(m.command_reset_failed(), { description: errorMessage(error) }),
			onSuccess: async () => {
				setResetOpen(false);
				setHandoff("");
				toast.success(m.command_reset_done());
				await queryClient.invalidateQueries({
					queryKey: orpc.admin.sessions.contextStats.key({ input: { sessionId } }),
				});
			},
		}),
	);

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

	if (!detail) return null;

	const isExternal = detail.chat.kind === "private" || detail.chat.kind === "group";
	const archived = detail.status === "archived";
	const showSetReceiving = isExternal && !detail.isReceiving;
	const showArchiveAction = archived || !detail.isReceiving || siblings.length > 1;
	const middleCount = 2 + (showSetReceiving ? 1 : 0) + (showArchiveAction ? 1 : 0);
	const spanOddLast = middleCount % 2 === 1;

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
		const previousReceiving = siblings.find((item) => item.isReceiving);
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

	return (
		<section className="space-y-2 border-t border-border pt-3">
			<SectionLabel className="px-0 pt-0">{m.chats_actions_title()}</SectionLabel>
			<div className="grid grid-cols-2 gap-2">
				<Button
					size="sm"
					variant="secondary"
					disabled={disconnected || compactMutation.isPending}
					leadingIcon={<Sparkles aria-hidden="true" />}
					onClick={() => setCompactOpen(true)}
					className="col-span-2"
				>
					{m.chats_action_compact()}
				</Button>
				<Button
					size="sm"
					variant="secondary"
					loading={compactMemories.isPending}
					disabled={disconnected || compactMemories.isPending}
					leadingIcon={<Brain aria-hidden="true" />}
					onClick={() => compactMemories.mutate({ conversationId: detail.id })}
					className="col-span-2"
				>
					{m.chats_action_compact_memories()}
				</Button>
				<Button
					size="sm"
					variant="secondary"
					disabled={disconnected}
					leadingIcon={<Pencil aria-hidden="true" />}
					onClick={() => setRenameOpen(true)}
				>
					{m.rename()}
				</Button>
				{showSetReceiving ? (
					<Button
						size="sm"
						variant="secondary"
						disabled={disconnected || setReceiving.isPending}
						leadingIcon={<Radio aria-hidden="true" />}
						onClick={makeReceiving}
					>
						{m.chats_set_receiving()}
					</Button>
				) : null}
				<Button
					size="sm"
					variant="secondary"
					disabled={disconnected || resetContext.isPending}
					leadingIcon={<RotateCcw aria-hidden="true" />}
					onClick={() => setResetOpen(true)}
					{...(!showArchiveAction && spanOddLast ? { className: "col-span-2" } : {})}
				>
					{m.chats_action_reset()}
				</Button>
				{archived ? (
					<Button
						size="sm"
						variant="secondary"
						disabled={disconnected || updateSession.isPending}
						leadingIcon={<RotateCcw aria-hidden="true" />}
						onClick={() => archiveOrRestore("active")}
						{...(spanOddLast ? { className: "col-span-2" } : {})}
					>
						{m.restore()}
					</Button>
				) : !detail.isReceiving ? (
					<Button
						size="sm"
						variant="secondary"
						disabled={disconnected || updateSession.isPending}
						leadingIcon={<Archive aria-hidden="true" />}
						onClick={() => archiveOrRestore("archived")}
						{...(spanOddLast ? { className: "col-span-2" } : {})}
					>
						{m.archive()}
					</Button>
				) : siblings.length > 1 ? (
					<Button
						size="sm"
						variant="secondary"
						disabled
						title={m.command_archive_receiving_hint()}
						leadingIcon={<Archive aria-hidden="true" />}
						{...(spanOddLast ? { className: "col-span-2" } : {})}
					>
						{m.archive()}
					</Button>
				) : null}
				<Button
					size="sm"
					variant="danger"
					disabled={disconnected}
					leadingIcon={<Trash2 aria-hidden="true" />}
					onClick={() => setDeleteOpen(true)}
					className="col-span-2"
				>
					{m.delete_session()}
				</Button>
			</div>
			<p className="text-xs text-muted-foreground">
				{!archived && detail.isReceiving && siblings.length > 1
					? `${m.command_archive_receiving_hint()} ${m.chats_actions_hint()}`
					: m.chats_actions_hint()}
			</p>

			<Dialog open={compactOpen} onOpenChange={setCompactOpen}>
				<DialogContent
					title={m.chats_action_compact()}
					footer={
						<>
							<Button size="sm" variant="ghost" onClick={() => setCompactOpen(false)}>
								{m.cancel()}
							</Button>
							<Button
								size="sm"
								variant="primary"
								loading={compactMutation.isPending}
								disabled={disconnected || compactMutation.isPending}
								onClick={() => {
									const trimmed = compactInstructions.trim();
									compactMutation.mutate({
										...(trimmed.length > 0 ? { instructions: trimmed } : {}),
										sessionId: detail.id,
									});
								}}
							>
								{m.chats_action_compact()}
							</Button>
						</>
					}
				>
					<Field label={m.command_compact_instructions_placeholder()}>
						<Textarea
							value={compactInstructions}
							onValueChange={setCompactInstructions}
							placeholder={m.command_compact_instructions_placeholder()}
						/>
					</Field>
				</DialogContent>
			</Dialog>

			<ConfirmDialog
				open={resetOpen}
				onOpenChange={setResetOpen}
				title={m.chats_reset_title({ session: detail.title })}
				description={
					<div className="space-y-3">
						<p>{m.chats_reset_body()}</p>
						<Field label={m.chats_reset_handoff_label()}>
							<Textarea value={handoff} onValueChange={setHandoff} />
						</Field>
					</div>
				}
				confirmLabel={m.chats_action_reset()}
				loading={resetContext.isPending}
				confirmDisabled={disconnected}
				onConfirm={() => {
					const trimmed = handoff.trim();
					resetContext.mutate({
						...(trimmed.length > 0 ? { handoff: trimmed } : {}),
						sessionId: detail.id,
					});
				}}
			/>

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
		</section>
	);
}
