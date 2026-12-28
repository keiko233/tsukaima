"use client";

import { keepPreviousData, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { AlertCircle, MessageSquare, SquareTerminal } from "lucide-react";
import { useMemo } from "react";
import { orpc } from "@/lib/api";
import { errorMessage, useToast } from "@/lib/toast";
import { useConnection } from "@/lib/use-event-stream";
import { m } from "@/paraglide/messages";
import { formatTimestamp } from "../../lib/format";
import type { PaletteItem } from "@tsukaima/ui";
import type { PaletteGroupResult } from "./types";

export function useChatsPaletteProvider(
	debouncedQuery: string,
	/** False while the operator has typed past `debouncedQuery`. */
	current: boolean,
	enabled: boolean,
): PaletteGroupResult {
	const navigate = useNavigate();
	const queryClient = useQueryClient();
	const toast = useToast();
	const { disconnected } = useConnection();
	const trimmed = debouncedQuery.trim();
	const limit = trimmed.length === 0 ? 6 : 8;

	const query = useQuery({
		...orpc.admin.sessions.search.queryOptions({
			input: { limit, ...(trimmed.length === 0 ? {} : { query: trimmed }) },
		}),
		enabled,
		placeholderData: keepPreviousData,
	});

	// Rows of an earlier query stay visible only if they also match the new one, else `Enter`
	// right after typing would open an unrelated chat.
	const matched = current && !query.isPlaceholderData;

	const updateStatus = useMutation(
		orpc.admin.sessions.update.mutationOptions({
			onError: (error) =>
				toast.error(m.shell_palette_action_failed(), { description: errorMessage(error) }),
			onSuccess: async () => {
				await Promise.all([
					queryClient.invalidateQueries({ queryKey: orpc.admin.chats.key() }),
					queryClient.invalidateQueries({ queryKey: orpc.admin.sessions.key() }),
				]);
			},
		}),
	);

	const items = useMemo<PaletteItem[]>(() => {
		if (query.isError) {
			return [
				{
					id: "chats:error",
					group: "chats",
					icon: <AlertCircle aria-hidden="true" />,
					title: m.shell_palette_group_failed(),
					detail: m.shell_palette_retry(),
					matched: true,
					keepOpen: true,
					run: () => void query.refetch(),
				},
			];
		}

		return (query.data ?? []).slice(0, 8).map((session) => {
			const isWorkspace = session.kind === "workspace";
			const openSession = () => {
				if (isWorkspace) {
					void navigate({ params: { sessionId: session.id }, to: "/workspace/$sessionId" });
				} else {
					void navigate({ params: { sessionId: session.id }, to: "/chat/$sessionId" });
				}
			};
			return {
				id: `chat:${session.id}`,
				group: "chats",
				icon: isWorkspace ? (
					<SquareTerminal aria-hidden="true" />
				) : (
					<MessageSquare aria-hidden="true" />
				),
				title: session.chatTitle,
				detail: m.shell_palette_chat_detail({
					session: session.title,
					time: formatTimestamp(session.updatedAt),
				}),
				matched,
				actions: [
					{
						id: `chat:${session.id}:open`,
						label: m.shell_palette_action_open(),
						run: openSession,
					},
					{
						id: `chat:${session.id}:archive`,
						label: m.shell_palette_action_archive(),
						disabled: disconnected,
						run: () => {
							void updateStatus
								.mutateAsync({ sessionId: session.id, status: "archived" })
								.then(() => {
									toast.show({
										title: m.shell_palette_chat_archived({ title: session.chatTitle }),
										undo: async () => {
											await updateStatus.mutateAsync({
												sessionId: session.id,
												status: "active",
											});
											toast.success(
												m.shell_palette_chat_restored({ title: session.chatTitle }),
											);
										},
									});
								});
						},
					},
				],
				run: openSession,
			};
		});
	}, [disconnected, matched, navigate, query, toast, updateStatus]);

	return { items, loading: query.isFetching };
}
