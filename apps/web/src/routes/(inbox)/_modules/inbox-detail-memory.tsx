"use client";

import { useMutation, useQuery } from "@tanstack/react-query";
import type { InboxMemoryItem, MemoryRow } from "@tsukaima/contracts";
import {
	Banner,
	Button,
	Disclosure,
	DisclosurePanel,
	DisclosureTrigger,
	SettingsGroup,
	type PageHeaderAction,
} from "@tsukaima/ui";
import { Check } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { client, orpc } from "@/lib/api";
import { errorMessage, useToast } from "@/lib/toast";
import { useConnection } from "@/lib/use-event-stream";
import { m } from "@/paraglide/messages";
import { getLocale } from "@/paraglide/runtime";
import { useInvalidateInbox } from "./inbox-data";
import { InboxDetailShell } from "./inbox-detail-shared";
import type { InboxDetailActionHandlers } from "./inbox-detail-task";
import {
	formatInboxDuration,
	formatInboxTime,
	inboxItemTitle,
	memoryKindLabel,
	waitingDurationMs,
	type InboxKindFilter,
} from "./inbox-helpers";

function MemoryReviewRow({
	conversationTitle,
	disabled,
	locale,
	memory,
	nowMs,
	onApprove,
	onReject,
	pendingId,
}: {
	readonly conversationTitle: string | undefined;
	readonly disabled: boolean;
	readonly locale: string;
	readonly memory: MemoryRow;
	readonly nowMs: number;
	readonly onApprove: (id: string) => void;
	readonly onReject: (id: string) => void;
	readonly pendingId: string | null;
}) {
	const hasExtraContent =
		memory.content.trim().length > 0 && memory.content.trim() !== memory.summary.trim();
	const rowPending = pendingId === memory.id;
	const metaParts = [
		...(conversationTitle ? [m.inbox_memory_from({ conversation: conversationTitle })] : []),
		memoryKindLabel(memory.kind),
		formatInboxTime(memory.createdAt, nowMs, locale),
	];

	return (
		<div className="flex flex-col gap-2 border-b border-border px-4 py-3 last:border-b-0">
			<div className="flex flex-wrap items-start justify-between gap-3">
				<div className="flex min-w-0 flex-1 flex-col gap-1">
					<p className="text-base wrap-anywhere text-ink">{memory.summary}</p>
					<p className="text-xs text-muted-foreground">{metaParts.join(" · ")}</p>
				</div>
				<div className="flex shrink-0 items-center gap-1.5">
					<Button
						variant="secondary"
						size="sm"
						className="max-md:h-11"
						loading={rowPending}
						disabled={disabled || pendingId !== null}
						onClick={() => onApprove(memory.id)}
					>
						{m.inbox_action_remember()}
					</Button>
					<Button
						variant="ghost"
						size="sm"
						className="max-md:h-11"
						disabled={disabled || pendingId !== null}
						onClick={() => onReject(memory.id)}
					>
						{m.inbox_action_dont_remember()}
					</Button>
				</div>
			</div>
			{hasExtraContent ? (
				<Disclosure>
					<DisclosureTrigger>{m.inbox_memory_expand()}</DisclosureTrigger>
					<DisclosurePanel className="pt-1">
						<p className="text-sm whitespace-pre-wrap wrap-anywhere text-ink-soft">
							{memory.content}
						</p>
					</DisclosurePanel>
				</Disclosure>
			) : null}
		</div>
	);
}

export function InboxDetailMemory({
	focusHeadingToken,
	item,
	kindFilter,
	nowMs,
	onAnswered,
	registerHandlers,
}: {
	readonly focusHeadingToken?: string;
	readonly item: InboxMemoryItem;
	readonly kindFilter: InboxKindFilter;
	readonly nowMs: number;
	readonly onAnswered: (answeredId: string) => void;
} & InboxDetailActionHandlers) {
	const toast = useToast();
	const { disconnected } = useConnection();
	const invalidateInbox = useInvalidateInbox();
	const locale = getLocale() === "zh-cn" ? "zh-CN" : "en";
	const [pendingId, setPendingId] = useState<string | null>(null);
	const [batchRunning, setBatchRunning] = useState(false);
	const [batchFailure, setBatchFailure] = useState<{ failed: number; total: number } | null>(null);
	const itemId = item.id;
	const mountedRef = useRef(true);
	useEffect(() => {
		mountedRef.current = true;
		return () => {
			mountedRef.current = false;
		};
	}, []);

	useEffect(() => {
		registerHandlers?.({});
	});

	const chatsQuery = useQuery({
		...orpc.admin.chats.list.queryOptions({ input: { status: "all" } }),
		staleTime: 60_000,
	});

	const conversationTitles = useMemo(() => {
		const map = new Map<string, string>();
		for (const chat of chatsQuery.data ?? []) {
			for (const session of chat.sessions) {
				map.set(session.id, chat.title || session.title);
			}
		}
		return map;
	}, [chatsQuery.data]);

	const restoreMemories = async (ids: readonly string[]) => {
		try {
			for (const id of ids) {
				await client.admin.memory.update({ id, status: "pending" });
			}
			toast.info(m.inbox_toast_undone());
			await invalidateInbox();
		} catch (error) {
			toast.error(m.inbox_toast_undo_failed(), {
				description: errorMessage(error),
			});
			await invalidateInbox();
		}
	};

	const approveOne = useMutation(
		orpc.admin.memory.approve.mutationOptions({
			onError: (error) => {
				if (mountedRef.current) setPendingId(null);
				toast.error(m.inbox_toast_action_failed({ action: m.inbox_action_remember() }), {
					description: errorMessage(error),
				});
			},
			onSuccess: async (_row, vars) => {
				if (mountedRef.current) setPendingId(null);
				toast.success(m.inbox_toast_remembered(), {
					undo: () => restoreMemories([vars.id]),
				});
				await invalidateInbox();
				if (item.total <= 1 && mountedRef.current) onAnswered(itemId);
			},
		}),
	);

	const rejectOne = useMutation(
		orpc.admin.memory.reject.mutationOptions({
			onError: (error) => {
				if (mountedRef.current) setPendingId(null);
				toast.error(m.inbox_toast_action_failed({ action: m.inbox_action_dont_remember() }), {
					description: errorMessage(error),
				});
			},
			onSuccess: async (_row, vars) => {
				if (mountedRef.current) setPendingId(null);
				toast.success(m.inbox_toast_not_remembered(), {
					undo: () => restoreMemories([vars.id]),
				});
				await invalidateInbox();
				if (item.total <= 1 && mountedRef.current) onAnswered(itemId);
			},
		}),
	);

	const handleRememberAll = async () => {
		if (disconnected || batchRunning || item.memories.length === 0) return;
		setBatchRunning(true);
		setBatchFailure(null);
		const succeededIds: string[] = [];
		let failedCount = 0;

		for (const memory of item.memories) {
			try {
				await client.admin.memory.approve({ id: memory.id });
				succeededIds.push(memory.id);
			} catch {
				failedCount += 1;
			}
		}

		if (mountedRef.current) setBatchRunning(false);
		await invalidateInbox();

		if (failedCount > 0 && mountedRef.current) {
			setBatchFailure({ failed: failedCount, total: item.memories.length });
		}
		if (succeededIds.length > 0) {
			toast.success(m.inbox_toast_remembered_all({ count: succeededIds.length }), {
				undo: () => restoreMemories(succeededIds),
			});
			if (failedCount === 0 && item.total <= succeededIds.length && mountedRef.current) {
				onAnswered(itemId);
			}
		} else if (failedCount > 0) {
			toast.error(m.inbox_toast_action_failed({ action: m.inbox_action_remember_all() }));
		}
	};

	const waitDuration = formatInboxDuration(waitingDurationMs(item.since, nowMs));
	const headerActions: PageHeaderAction[] = [
		{
			id: "remember-all",
			label: m.inbox_action_remember_all(),
			icon: <Check aria-hidden="true" />,
			primary: true,
			loading: batchRunning,
			disabled: disconnected || batchRunning || pendingId !== null,
			onSelect: () => {
				void handleRememberAll();
			},
		},
	];

	return (
		<InboxDetailShell
			title={inboxItemTitle(item)}
			meta={[m.inbox_waiting({ duration: waitDuration })]}
			actions={headerActions}
			kindFilter={kindFilter}
			{...(focusHeadingToken === undefined ? {} : { focusHeadingToken })}
		>
			{batchFailure !== null ? (
				<Banner
					tone="warning"
					title={m.inbox_memory_remember_all_partial({
						failed: batchFailure.failed,
						total: batchFailure.total,
					})}
				/>
			) : null}

			<SettingsGroup>
				{item.memories.map((memory) => {
					const convId = memory.sourceConversationId ?? memory.conversationId;
					const conversationTitle = convId ? conversationTitles.get(convId) : undefined;
					return (
						<MemoryReviewRow
							key={memory.id}
							conversationTitle={conversationTitle}
							disabled={disconnected || batchRunning}
							locale={locale}
							memory={memory}
							nowMs={nowMs}
							pendingId={pendingId}
							onApprove={(id) => {
								setPendingId(id);
								approveOne.mutate({ id });
							}}
							onReject={(id) => {
								setPendingId(id);
								rejectOne.mutate({ id });
							}}
						/>
					);
				})}
			</SettingsGroup>
		</InboxDetailShell>
	);
}
