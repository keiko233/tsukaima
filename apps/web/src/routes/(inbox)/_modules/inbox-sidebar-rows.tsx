"use client";

import { Link } from "@tanstack/react-router";
import type { InboxHandled, InboxItem } from "@tsukaima/contracts";
import { Button, Chip, ListRow, ListRowIconTile } from "@tsukaima/ui";
import { AlertTriangle, ChevronRight } from "lucide-react";
import { m } from "@/paraglide/messages";
import { formatDateTime } from "../../_modules/lib/format";
import {
	formatInboxDuration,
	formatInboxTime,
	inboxContextLabel,
	inboxHandledIcon,
	inboxHandledTitle,
	inboxItemDescription,
	inboxItemIcon,
	inboxItemTitle,
	waitingDurationMs,
	type InboxKindFilter,
} from "./inbox-helpers";

export function kindToSearch(kind: InboxKindFilter): { kind?: "approval" | "request" } {
	return kind === "all" ? {} : { kind };
}

export function InboxFilterChips({
	counts,
	kindFilter,
	onSelect,
}: {
	readonly counts?:
		| { readonly all: number; readonly approval: number; readonly request: number }
		| undefined;
	readonly kindFilter: InboxKindFilter;
	readonly onSelect: (next: InboxKindFilter) => void;
}) {
	return (
		<div
			role="group"
			aria-label={m.inbox_filter_label()}
			className="flex flex-wrap items-center gap-1.5 touch:gap-2"
		>
			<Chip
				selected={kindFilter === "all"}
				{...(counts === undefined ? {} : { count: counts.all })}
				onSelectedChange={() => onSelect("all")}
			>
				{m.inbox_chip_all()}
			</Chip>
			<Chip
				selected={kindFilter === "approval"}
				{...(counts === undefined ? {} : { count: counts.approval })}
				onSelectedChange={() => onSelect("approval")}
			>
				{m.inbox_chip_approval()}
			</Chip>
			<Chip
				selected={kindFilter === "request"}
				{...(counts === undefined ? {} : { count: counts.request })}
				onSelectedChange={() => onSelect("request")}
			>
				{m.inbox_chip_request()}
			</Chip>
		</div>
	);
}

function renderInboxDescription(item: InboxItem, nowMs: number) {
	if (item.source === "task") {
		const ctx = inboxContextLabel(item.context);
		if (ctx) {
			const wait = m.inbox_waiting({
				duration: formatInboxDuration(waitingDurationMs(item.since, nowMs)),
			});
			return (
				<span className="flex min-w-0 items-center gap-1">
					<span className="min-w-0 truncate">{ctx}</span>
					<span className="shrink-0 tabular-nums">{wait}</span>
				</span>
			);
		}
	}
	return inboxItemDescription(item, nowMs);
}

export function InboxItemRow({
	compact,
	item,
	kindFilter,
	locale,
	nowMs,
	onNavigate,
	selected,
}: {
	readonly compact: boolean;
	readonly item: InboxItem;
	readonly kindFilter: InboxKindFilter;
	readonly locale: string;
	readonly nowMs: number;
	readonly onNavigate: () => void;
	readonly selected: boolean;
}) {
	const Icon = inboxItemIcon(item);
	const title = inboxItemTitle(item);
	const description = renderInboxDescription(item, nowMs);
	const timeLabel = formatInboxTime(item.since, nowMs, locale);
	const fullTime = formatDateTime(item.since);

	return (
		<ListRow
			variant={compact ? "page" : "item"}
			selected={selected}
			leading={<ListRowIconTile icon={<Icon />} />}
			title={title}
			description={description}
			meta={
				compact ? undefined : (
					<time dateTime={item.since} title={fullTime}>
						{timeLabel}
					</time>
				)
			}
			status={
				compact ? (
					<ChevronRight aria-hidden="true" className="size-4 shrink-0 text-muted-foreground" />
				) : undefined
			}
			render={
				<Link
					data-inbox-row-id={item.id}
					to="/inbox/$itemId"
					params={{ itemId: item.id }}
					search={kindToSearch(kindFilter)}
					onClick={onNavigate}
				/>
			}
		/>
	);
}

export function InboxHandledRow({
	compact,
	entry,
	kindFilter,
	locale,
	nowMs,
	onNavigate,
	selected,
}: {
	readonly compact: boolean;
	readonly entry: InboxHandled;
	readonly kindFilter: InboxKindFilter;
	readonly locale: string;
	readonly nowMs: number;
	readonly onNavigate: () => void;
	readonly selected: boolean;
}) {
	const Icon = inboxHandledIcon();
	const title = inboxHandledTitle(entry);
	const description = inboxContextLabel(entry.context) ?? undefined;
	const timeLabel = formatInboxTime(entry.handledAt, nowMs, locale);
	const fullTime = formatDateTime(entry.handledAt);

	return (
		<ListRow
			variant={compact ? "page" : "item"}
			selected={selected}
			leading={<ListRowIconTile icon={<Icon />} />}
			title={title}
			description={description}
			meta={
				compact ? undefined : (
					<time dateTime={entry.handledAt} title={fullTime}>
						{timeLabel}
					</time>
				)
			}
			status={
				compact ? (
					<ChevronRight aria-hidden="true" className="size-4 shrink-0 text-muted-foreground" />
				) : undefined
			}
			render={
				<Link
					data-inbox-row-id={entry.id}
					to="/inbox/$itemId"
					params={{ itemId: entry.id }}
					search={kindToSearch(kindFilter)}
					onClick={onNavigate}
				/>
			}
		/>
	);
}

export function PartialFailureRow({ onRetry }: { readonly onRetry: () => void }) {
	return (
		<div
			role="status"
			className="mx-2 my-1 flex items-center justify-between gap-2 rounded-lg bg-warning-soft px-3 py-2 text-xs text-ink max-md:mx-4 max-md:my-2"
		>
			<span className="inline-flex min-w-0 items-center gap-1.5">
				<AlertTriangle aria-hidden="true" className="size-3.5 shrink-0 text-warning" />
				<span className="truncate">{m.inbox_partial_warning()}</span>
			</span>
			<Button variant="secondary" size="sm" onClick={onRetry}>
				{m.inbox_action_retry()}
			</Button>
		</div>
	);
}
