"use client";

import { useMutation, useQuery } from "@tanstack/react-query";
import { FileText, Music2, Send, Video } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import type { MediaItemSummary, MessagePart } from "@tsukaima/contracts";
import {
	Button,
	Dialog,
	DialogContent,
	Field,
	Select,
	SelectContent,
	SelectEmpty,
	SelectItem,
	SelectList,
	SelectSearch,
	SelectTrigger,
	SelectValue,
	Textarea,
} from "@tsukaima/ui";
import { orpc } from "@/lib/api";
import { errorMessage, useToast } from "@/lib/toast";
import { useConnection } from "@/lib/use-event-stream";
import { m } from "@/paraglide/messages";
import { MAX_SEND_MEDIA, mediaContentUrl, mediaDisplayTitle } from "./media-helpers";

function toMessagePart(item: MediaItemSummary): MessagePart {
	switch (item.kind) {
		case "image":
			return { mediaId: item.id, mimeType: item.mimeType, type: "image" };
		case "sticker":
			return { mediaId: item.id, type: "sticker" };
		case "audio":
			return {
				...(item.durationMs !== null ? { durationMs: item.durationMs } : {}),
				mediaId: item.id,
				mimeType: item.mimeType,
				type: "audio",
			};
		case "video":
			return {
				...(item.durationMs !== null ? { durationMs: item.durationMs } : {}),
				mediaId: item.id,
				mimeType: item.mimeType,
				type: "video",
			};
		case "file":
			return {
				fileName: mediaDisplayTitle(item),
				mediaId: item.id,
				mimeType: item.mimeType,
				type: "file",
			};
	}
}

export function MediaSendDialog({
	items,
	open,
	onOpenChange,
	onSent,
}: {
	readonly items: readonly MediaItemSummary[];
	readonly open: boolean;
	readonly onOpenChange: (open: boolean) => void;
	readonly onSent?: () => void;
}) {
	const toast = useToast();
	const { disconnected } = useConnection();
	const [sessionId, setSessionId] = useState("");
	const [chatSearch, setChatSearch] = useState("");
	const [text, setText] = useState("");

	useEffect(() => {
		if (!open) {
			setSessionId("");
			setChatSearch("");
			setText("");
		}
	}, [open]);

	const chatsQuery = useQuery({
		...orpc.admin.chats.list.queryOptions({ input: { status: "active" } }),
		enabled: open,
	});

	const externalSessions = useMemo(() => {
		const chats = chatsQuery.data ?? [];
		const q = chatSearch.trim().toLowerCase();
		const rows: { readonly id: string; readonly label: string; readonly chatTitle: string }[] = [];
		for (const chat of chats) {
			if (chat.kind !== "group" && chat.kind !== "private") continue;
			for (const session of chat.sessions) {
				if (session.status !== "active") continue;
				const label = session.title ? `${chat.title} · ${session.title}` : chat.title;
				if (q.length > 0 && !label.toLowerCase().includes(q)) continue;
				rows.push({ id: session.id, label, chatTitle: chat.title });
			}
		}
		return rows;
	}, [chatSearch, chatsQuery.data]);

	const selectedSession = useMemo(
		() => externalSessions.find((entry) => entry.id === sessionId),
		[externalSessions, sessionId],
	);

	const sendMutation = useMutation(
		orpc.admin.sessions.send.mutationOptions({
			onError: (error) =>
				toast.error(m.library_media_send_failed(), { description: errorMessage(error) }),
			onSuccess: () => {
				toast.success(
					m.library_media_send_success({
						chat: selectedSession?.chatTitle ?? "",
					}),
				);
				onOpenChange(false);
				onSent?.();
			},
		}),
	);

	const limitedItems = items.slice(0, MAX_SEND_MEDIA);
	const canSubmit =
		!disconnected &&
		!sendMutation.isPending &&
		sessionId.length > 0 &&
		text.trim().length > 0 &&
		limitedItems.length > 0;

	const handleSubmit = () => {
		if (!canSubmit) return;
		const messageText = text.trim();
		const parts: MessagePart[] = [
			{ text: messageText, type: "text" },
			...limitedItems.map(toMessagePart),
		];
		sendMutation.mutate({
			parts,
			sessionId,
			target: "channel",
			text: messageText,
		});
	};

	return (
		<Dialog open={open} onOpenChange={onOpenChange}>
			<DialogContent
				title={m.library_media_send_title()}
				description={m.library_media_send_description()}
				dismissible={!sendMutation.isPending}
				footer={
					<>
						<Button
							variant="ghost"
							disabled={sendMutation.isPending}
							onClick={() => onOpenChange(false)}
						>
							{m.library_media_send_cancel()}
						</Button>
						<Button
							variant="primary"
							disabled={!canSubmit}
							loading={sendMutation.isPending}
							leadingIcon={<Send aria-hidden="true" />}
							onClick={handleSubmit}
						>
							{selectedSession
								? m.library_media_send_confirm({ chat: selectedSession.chatTitle })
								: m.library_media_send_confirm_empty()}
						</Button>
					</>
				}
			>
				<div className="flex flex-col gap-4">
					<Field label={m.library_media_send_chat_label()}>
						<Select value={sessionId || null} onValueChange={setSessionId}>
							<SelectTrigger
								aria-label={m.library_media_send_chat_label()}
								placeholder={m.library_media_send_chat_placeholder()}
							>
								<SelectValue placeholder={m.library_media_send_chat_placeholder()} />
							</SelectTrigger>
							<SelectContent>
								<SelectSearch
									placeholder={m.library_media_send_chat_search()}
									value={chatSearch}
									onChange={(event) => setChatSearch(event.target.value)}
								/>
								{externalSessions.length === 0 ? (
									<SelectEmpty>{m.library_media_send_chat_empty()}</SelectEmpty>
								) : (
									<SelectList>
										{externalSessions.map((entry) => (
											<SelectItem key={entry.id} value={entry.id} label={entry.label}>
												{entry.label}
											</SelectItem>
										))}
									</SelectList>
								)}
							</SelectContent>
						</Select>
					</Field>

					<Field label={m.library_media_send_message_label()}>
						<Textarea
							value={text}
							onValueChange={setText}
							placeholder={m.library_media_send_message_placeholder()}
							rows={3}
						/>
					</Field>

					<div className="flex flex-wrap gap-2">
						{limitedItems.map((item) => (
							<div
								key={item.id}
								className="flex size-14 shrink-0 items-center justify-center overflow-hidden rounded-lg border border-border bg-sunk"
								title={mediaDisplayTitle(item)}
							>
								{item.kind === "image" || item.kind === "sticker" ? (
									<img
										src={mediaContentUrl(item.id)}
										alt={mediaDisplayTitle(item)}
										loading="lazy"
										className="size-full object-cover"
									/>
								) : item.kind === "video" ? (
									<Video aria-hidden="true" className="size-5 text-muted-foreground" />
								) : item.kind === "audio" ? (
									<Music2 aria-hidden="true" className="size-5 text-muted-foreground" />
								) : (
									<FileText aria-hidden="true" className="size-5 text-muted-foreground" />
								)}
							</div>
						))}
					</div>
				</div>
			</DialogContent>
		</Dialog>
	);
}
