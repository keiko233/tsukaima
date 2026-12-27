"use client";

import { Link, useNavigate, useRouterState } from "@tanstack/react-router";
import type { InboxHandled, InboxItem } from "@tsukaima/contracts";
import {
	Button,
	Chip,
	EmptyState,
	ErrorState,
	ListRow,
	ListRowIconTile,
	PageHeader,
	SectionLabel,
	SidebarHeader,
	Skeleton,
} from "@tsukaima/ui";
import { AlertTriangle, ChevronRight, CircleCheck, Search } from "lucide-react";
import { lazy, Suspense, useRef, type KeyboardEvent } from "react";
import { m } from "@/paraglide/messages";
import { getLocale } from "@/paraglide/runtime";
import { formatDateTime } from "../../_modules/lib/format";
import { useShellActions, useShellNavigation } from "../../_modules/shell/shell-navigation";
import { useInboxFeed, useNowTick } from "./inbox-data";

const LazyInboxCompactCard = lazy(() =>
	import("./inbox-compact-card").then((mod) => ({ default: mod.InboxCompactCard })),
);
import {
	countInboxKinds,
	filterInboxItems,
	formatInboxTime,
	inboxContextLabel,
	inboxHandledIcon,
	inboxHandledTitle,
	inboxItemDescription,
	inboxItemIcon,
	inboxItemTitle,
	isCompactCardEligible,
	parseInboxKindSearch,
	partitionInboxItems,
	type InboxKindFilter,
} from "./inbox-helpers";

function kindToSearch(kind: InboxKindFilter): { kind?: "approval" | "request" } {
	return kind === "all" ? {} : { kind };
}

function InboxFilterChips({
	counts,
	kindFilter,
	onSelect,
}: {
	readonly counts: { readonly all: number; readonly approval: number; readonly request: number };
	readonly kindFilter: InboxKindFilter;
	readonly onSelect: (next: InboxKindFilter) => void;
}) {
	return (
		<div
			role="group"
			aria-label={m.inbox_filter_label()}
			className="flex flex-wrap items-center gap-1.5"
		>
			<Chip
				selected={kindFilter === "all"}
				count={counts.all}
				onSelectedChange={() => onSelect("all")}
			>
				{m.inbox_chip_all()}
			</Chip>
			<Chip
				selected={kindFilter === "approval"}
				count={counts.approval}
				onSelectedChange={() => onSelect("approval")}
			>
				{m.inbox_chip_approval()}
			</Chip>
			<Chip
				selected={kindFilter === "request"}
				count={counts.request}
				onSelectedChange={() => onSelect("request")}
			>
				{m.inbox_chip_request()}
			</Chip>
		</div>
	);
}

function InboxItemRow({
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
	const description = inboxItemDescription(item, nowMs);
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

function InboxHandledRow({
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

function PartialFailureRow({ onRetry }: { readonly onRetry: () => void }) {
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

export function InboxSidebarContent({
	onNavigate,
	selectedId,
}: {
	readonly onNavigate: () => void;
	readonly selectedId?: string;
}) {
	const { mobile: compact } = useShellNavigation();
	const { openPalette } = useShellActions();
	const navigate = useNavigate();
	const rawKind = useRouterState({
		select: (state) => (state.location.search as { kind?: unknown }).kind,
	});
	const kindFilter = parseInboxKindSearch(rawKind);
	const inbox = useInboxFeed();
	const nowMs = useNowTick(15_000);
	const locale = getLocale() === "zh-cn" ? "zh-CN" : "en";
	const listRef = useRef<HTMLDivElement>(null);

	const setFilter = (next: InboxKindFilter) => {
		void navigate({
			to: "/inbox",
			search: kindToSearch(next),
		});
	};

	const handleListKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
		if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
		const container = listRef.current;
		if (!container) return;
		const links = Array.from(container.querySelectorAll<HTMLAnchorElement>("a[data-inbox-row-id]"));
		if (links.length === 0) return;
		const active = document.activeElement;
		const currentIndex = links.findIndex((link) => link === active);
		const selectedIndex =
			selectedId === undefined
				? -1
				: links.findIndex((link) => link.getAttribute("data-inbox-row-id") === selectedId);
		const baseIndex = currentIndex >= 0 ? currentIndex : selectedIndex;
		const nextIndex =
			event.key === "ArrowDown"
				? Math.min(links.length - 1, baseIndex + 1)
				: Math.max(0, baseIndex <= 0 ? 0 : baseIndex - 1);
		const nextLink = links[nextIndex];
		if (!nextLink) return;
		event.preventDefault();
		nextLink.focus();
		if (!compact) {
			nextLink.click();
		}
	};

	const allItems = inbox.data?.items ?? [];
	const handled = inbox.data?.handled ?? [];
	const failedSources = inbox.data?.failedSources ?? [];
	const counts = countInboxKinds(allItems);
	const filtered = filterInboxItems(allItems, kindFilter);
	const { blocking, later } = partitionInboxItems(filtered);
	const firstBlocking = blocking[0];
	const compactCardItem =
		compact && firstBlocking && isCompactCardEligible(firstBlocking) ? firstBlocking : null;
	const visibleBlocking = compactCardItem ? blocking.slice(1) : blocking;
	const isFilteredEmpty = allItems.length > 0 && filtered.length === 0;
	const isCompletelyEmpty = allItems.length === 0 && handled.length === 0 && failedSources.length === 0;

	return (
		<div className="flex min-h-0 flex-1 flex-col bg-sidebar max-md:bg-background">
			{compact ? (
				<div className="shrink-0">
					<PageHeader
						title={m.inbox_title()}
						list
						actions={[
							{
								id: "search",
								label: m.shell_search(),
								icon: <Search aria-hidden="true" />,
								onSelect: openPalette,
							},
						]}
					/>
					{kindFilter !== "all" ? (
						<div className="border-b border-border px-4 py-2">
							<InboxFilterChips
								counts={counts}
								kindFilter={kindFilter}
								onSelect={setFilter}
							/>
						</div>
					) : null}
				</div>
			) : (
				<SidebarHeader title={m.inbox_title()}>
					<InboxFilterChips
						counts={counts}
						kindFilter={kindFilter}
						onSelect={setFilter}
					/>
				</SidebarHeader>
			)}

			<div
				ref={listRef}
				onKeyDown={handleListKeyDown}
				className="min-h-0 flex-1 overflow-y-auto px-2 pb-3 max-md:px-0 max-md:pb-4"
			>
				{inbox.isPending ? (
					<div className="px-2 py-4 max-md:px-4">
						<Skeleton variant="rows" count={4} />
					</div>
				) : inbox.isError ? (
					<div className="grid h-full place-items-center p-4">
						<ErrorState
							variant="block"
							title={m.inbox_error_title()}
							description={inbox.error.message}
							onRetry={() => void inbox.refetch()}
						/>
					</div>
				) : (
					<>
						{failedSources.length > 0 ? (
							<PartialFailureRow onRetry={() => void inbox.refetch()} />
						) : null}

						{isCompletelyEmpty ? (
							<EmptyState
								className="py-10"
								icon={<CircleCheck aria-hidden="true" />}
								title={m.inbox_empty_title()}
								description={m.inbox_empty_description()}
							/>
						) : isFilteredEmpty ? (
							<EmptyState
								className="py-10"
								icon={<CircleCheck aria-hidden="true" />}
								title={m.inbox_filtered_empty_title()}
								action={
									<Button variant="secondary" size="sm" onClick={() => setFilter("all")}>
										{m.inbox_action_clear_filter()}
									</Button>
								}
							/>
						) : null}

						{compactCardItem ? (
							<Suspense fallback={null}>
								<LazyInboxCompactCard
									item={compactCardItem}
									kindFilter={kindFilter}
									nowMs={nowMs}
									onNavigate={onNavigate}
								/>
							</Suspense>
						) : null}

						{visibleBlocking.length > 0 ? (
							<section aria-label={m.inbox_group_blocking()}>
								<SectionLabel className={compact ? "px-4 pt-4 pb-1.5" : undefined}>
									{m.inbox_group_blocking()}
								</SectionLabel>
								<ul className="flex flex-col gap-0.5 max-md:gap-0">
									{visibleBlocking.map((item) => (
										<InboxItemRow
											key={item.id}
											compact={compact}
											item={item}
											kindFilter={kindFilter}
											locale={locale}
											nowMs={nowMs}
											onNavigate={onNavigate}
											selected={item.id === selectedId}
										/>
									))}
								</ul>
							</section>
						) : null}

						{later.length > 0 ? (
							<section aria-label={m.inbox_group_later()}>
								<SectionLabel className={compact ? "px-4 pt-4 pb-1.5" : undefined}>
									{m.inbox_group_later()}
								</SectionLabel>
								<ul className="flex flex-col gap-0.5 max-md:gap-0">
									{later.map((item) => (
										<InboxItemRow
											key={item.id}
											compact={compact}
											item={item}
											kindFilter={kindFilter}
											locale={locale}
											nowMs={nowMs}
											onNavigate={onNavigate}
											selected={item.id === selectedId}
										/>
									))}
								</ul>
							</section>
						) : null}

						{handled.length > 0 ? (
							<section aria-label={m.inbox_group_handled()}>
								<SectionLabel className={compact ? "px-4 pt-4 pb-1.5" : undefined}>
									{m.inbox_group_handled()}
								</SectionLabel>
								<ul className="flex flex-col gap-0.5 max-md:gap-0">
									{handled.map((entry) => (
										<InboxHandledRow
											key={entry.id}
											compact={compact}
											entry={entry}
											kindFilter={kindFilter}
											locale={locale}
											nowMs={nowMs}
											onNavigate={onNavigate}
											selected={entry.id === selectedId}
										/>
									))}
								</ul>
							</section>
						) : null}
					</>
				)}
			</div>
		</div>
	);
}
