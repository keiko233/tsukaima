"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Clock, Trash2 } from "lucide-react";
import { IconButton, Tag, TextLink } from "@tsukaima/ui";
import { orpc } from "@/lib/api";
import { errorMessage, useToast } from "@/lib/toast";
import { useConnection } from "@/lib/use-event-stream";
import { m } from "@/paraglide/messages";

export function WorkspaceQueueBar({ sessionId }: { readonly sessionId: string }) {
	const toast = useToast();
	const queryClient = useQueryClient();
	const { disconnected } = useConnection();

	const queue = useQuery({
		...orpc.admin.sessions.queue.list.queryOptions({ input: { sessionId } }),
	});

	const invalidate = async () => {
		await Promise.all([
			queryClient.invalidateQueries({
				queryKey: orpc.admin.sessions.queue.key({ input: { sessionId } }),
			}),
			queryClient.invalidateQueries({
				queryKey: orpc.admin.sessions.messages.key({ input: { sessionId } }),
			}),
		]);
	};

	const promote = useMutation(
		orpc.admin.sessions.queue.promote.mutationOptions({
			onError: (error) =>
				toast.error(m.workspace_queue_action_failed(), { description: errorMessage(error) }),
			onSuccess: async (result) => {
				if (result.status === "promoted") {
					toast.success(m.workspace_queue_promoted());
				} else if (result.status === "already_started") {
					toast.info(m.workspace_queue_already_started());
				} else if (result.status === "unsupported") {
					toast.info(m.workspace_queue_unsupported());
				}
				await invalidate();
			},
		}),
	);

	const cancel = useMutation(
		orpc.admin.sessions.queue.cancel.mutationOptions({
			onError: (error) =>
				toast.error(m.workspace_queue_action_failed(), { description: errorMessage(error) }),
			onSuccess: async (result) => {
				if (result.status === "cancelled") {
					toast.success(m.workspace_queue_cancelled());
				} else if (result.status === "already_started") {
					toast.info(m.workspace_queue_already_started());
				} else if (result.status === "unsupported") {
					toast.info(m.workspace_queue_unsupported());
				}
				await invalidate();
			},
		}),
	);

	const items = queue.data?.available ? queue.data.items : [];
	if (items.length === 0) return null;

	return (
		<ul
			aria-label={m.delivery_mode_follow_up()}
			className="mb-2 flex flex-col gap-1"
		>
			{items.map((item, index) => (
				<li
					key={item.id}
					className="flex min-h-9 items-center gap-2 rounded-lg border border-border bg-sunk px-3 py-1.5 text-sm text-ink-soft"
				>
					<Clock aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
					<span className="shrink-0 font-medium text-ink">
						{m.workspace_queue_label({ index: index + 1 })}:
					</span>
					<span className="min-w-0 flex-1 truncate">{item.text}</span>
					{item.delivery === "steer" ? (
						<Tag>{m.workspace_composer_steer()}</Tag>
					) : null}
					{item.delivery === "queue" ? (
						<TextLink
							disabled={disconnected || promote.isPending}
							onClick={() => promote.mutate({ id: item.id, sessionId })}
						>
							{m.workspace_queue_send_now()}
						</TextLink>
					) : null}
					<IconButton
						size="sm"
						label={m.workspace_queue_cancel()}
						disabled={disconnected || cancel.isPending}
						icon={<Trash2 aria-hidden="true" />}
						onClick={() => cancel.mutate({ id: item.id, sessionId })}
					/>
				</li>
			))}
		</ul>
	);
}
