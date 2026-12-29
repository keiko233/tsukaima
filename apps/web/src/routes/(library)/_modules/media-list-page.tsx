"use client";

import { useQuery } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import {
	CheckSquare,
	Download,
	Image as ImageIcon,
	LayoutGrid,
	List,
	Search,
	Send,
	Star,
	Trash2,
} from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
	Button,
	EmptyState,
	ErrorState,
	IconButton,
	Input,
	PageHeader,
	SelectionBar,
	Skeleton,
	type PageHeaderAction,
} from "@tsukaima/ui";
import { orpc } from "@/lib/api";
import { errorMessage, useToast } from "@/lib/toast";
import { m } from "@/paraglide/messages";
import { useMediaQuery } from "../../_modules/hooks/use-media-query";
import { useShellActions } from "../../_modules/shell/shell-navigation";
import { downloadMediaBatch, useMediaFacetsQuery, useMediaListInfiniteQuery } from "./media-data";
import { MediaDeleteFlow } from "./media-delete-dialog";
import {
	groupMediaByDay,
	hasActiveMediaFilters,
	MAX_DELETE_MEDIA,
	MAX_SEND_MEDIA,
	mediaPageTitle,
	readStoredMediaView,
	saveStoredMediaView,
	type MediaSearch,
	type MediaViewMode,
} from "./media-helpers";
import { MediaListTable } from "./media-list-table";
import { MediaCompactHeaderFilters, MediaDesktopToolbar } from "./media-list-toolbar";
import { MediaSendDialog } from "./media-send-dialog";
import { MediaTile } from "./media-tile";
import { useMediaSelection } from "./use-media-selection";

export function MediaListPage({ search }: { readonly search: MediaSearch }) {
	const navigate = useNavigate();
	const toast = useToast();
	const { openPalette } = useShellActions();
	const compact = useMediaQuery("(max-width: 767px)");

	const [storedView, setStoredView] = useState<MediaViewMode>(readStoredMediaView);
	const viewMode: MediaViewMode = search.view ?? storedView;
	const [queryInput, setQueryInput] = useState(search.q ?? "");
	const [chatSearch, setChatSearch] = useState("");
	const [deleteOpen, setDeleteOpen] = useState(false);
	const [sendOpen, setSendOpen] = useState(false);
	const sentinelRef = useRef<HTMLDivElement | null>(null);

	useEffect(() => {
		setQueryInput(search.q ?? "");
	}, [search.q]);

	const updateSearch = useCallback(
		(patch: Partial<MediaSearch>, replace = true) => {
			const next: Record<string, unknown> = { ...search, ...patch };
			for (const [key, value] of Object.entries(next)) {
				if (value === undefined || value === "" || value === false) {
					delete next[key];
				}
			}
			void navigate({ replace, search: next as MediaSearch, to: "/library/media" });
		},
		[navigate, search],
	);

	// Debounce prompt query into URL search params so reload preserves filters (P-LB-10).
	useEffect(() => {
		const trimmed = queryInput.trim();
		const current = search.q ?? "";
		if (trimmed === current) return;
		const timer = setTimeout(() => {
			updateSearch({ q: trimmed.length > 0 ? trimmed : undefined });
		}, 200);
		return () => clearTimeout(timer);
	}, [queryInput, search.q, updateSearch]);

	const facetsQuery = useMediaFacetsQuery();
	const listQuery = useMediaListInfiniteQuery(search);
	const chatsQuery = useQuery(orpc.admin.chats.list.queryOptions({ input: { status: "active" } }));

	const items = useMemo(
		() => listQuery.data?.pages.flatMap((page) => page.items) ?? [],
		[listQuery.data?.pages],
	);
	const dayGroups = useMemo(() => groupMediaByDay(items), [items]);
	const selection = useMediaSelection(items);

	const chatTitleBySessionId = useMemo(() => {
		const map = new Map<string, string>();
		for (const chat of chatsQuery.data ?? []) {
			for (const session of chat.sessions) {
				map.set(session.id, chat.title);
			}
		}
		return map;
	}, [chatsQuery.data]);

	const chatOptions = useMemo(() => {
		const q = chatSearch.trim().toLowerCase();
		const options: { readonly id: string; readonly label: string }[] = [];
		for (const chat of chatsQuery.data ?? []) {
			for (const session of chat.sessions) {
				const label = session.title ? `${chat.title} · ${session.title}` : chat.title;
				if (q.length > 0 && !label.toLowerCase().includes(q)) continue;
				options.push({ id: session.id, label });
			}
		}
		return options;
	}, [chatSearch, chatsQuery.data]);

	const { fetchNextPage, hasNextPage, isFetchingNextPage } = listQuery;
	useEffect(() => {
		const node = sentinelRef.current;
		if (!node || !hasNextPage || isFetchingNextPage) return;
		if (typeof IntersectionObserver === "undefined") return;
		const observer = new IntersectionObserver(
			(entries) => {
				if (entries.some((entry) => entry.isIntersecting)) void fetchNextPage();
			},
			{ rootMargin: "400px" },
		);
		observer.observe(node);
		return () => observer.disconnect();
	}, [fetchNextPage, hasNextPage, isFetchingNextPage, items.length]);

	const setView = (next: MediaViewMode) => {
		setStoredView(next);
		saveStoredMediaView(next);
		updateSearch({ view: next });
	};

	const clearAllFilters = () => {
		setQueryInput("");
		void navigate({ replace: true, search: {}, to: "/library/media" });
	};

	const facets = facetsQuery.data;
	const headerCount = useMemo(() => {
		if (hasActiveMediaFilters(search)) {
			if (
				search.favorite &&
				!search.kind &&
				!search.origin &&
				!search.model &&
				!search.q &&
				!search.conversationId
			) {
				return facets?.favoriteCount ?? items.length;
			}
			if (
				search.origin === "device_screenshot" &&
				!search.kind &&
				!search.favorite &&
				!search.model &&
				!search.q &&
				!search.conversationId
			) {
				return facets?.byOrigin.device_screenshot ?? items.length;
			}
			return items.length;
		}
		return facets?.totalCount ?? items.length;
	}, [facets, items.length, search]);

	const compactActions: PageHeaderAction[] = compact
		? [
				{
					id: "search",
					label: m.shell_search(),
					icon: <Search aria-hidden="true" />,
					onSelect: openPalette,
				},
				{
					id: "select",
					label: m.library_media_select_mode(),
					icon: <CheckSquare aria-hidden="true" />,
					pressed: selection.selectMode || selection.selectedIds.length > 0,
					onSelect: () => {
						if (selection.selectMode || selection.selectedIds.length > 0) {
							selection.clearSelection();
						} else {
							selection.setSelectMode(true);
						}
					},
				},
			]
		: [];

	const selectionActions = [
		{
			id: "download",
			label: m.library_media_action_download(),
			icon: <Download aria-hidden="true" />,
			run: () => downloadMediaBatch(selection.selectedIds),
		},
		{
			id: "favorite",
			label: selection.allSelectedFav
				? m.library_media_action_unfavorite()
				: m.library_media_action_favorite(),
			icon: <Star aria-hidden="true" />,
			run: () => void selection.toggleBulkFavorite(),
		},
		{
			id: "send",
			label: m.library_media_action_send(),
			icon: <Send aria-hidden="true" />,
			run: () => {
				if (selection.selectedIds.length > MAX_SEND_MEDIA) {
					toast.info(m.library_media_send_limit());
					return;
				}
				setSendOpen(true);
			},
		},
		{
			id: "delete",
			label: m.library_media_action_delete(),
			icon: <Trash2 aria-hidden="true" />,
			destructive: true,
			run: () => {
				if (selection.selectedIds.length > MAX_DELETE_MEDIA) {
					toast.info(m.library_media_delete_limit());
					return;
				}
				setDeleteOpen(true);
			},
		},
	];

	const filtered = hasActiveMediaFilters(search);
	const flatIndexById = useMemo(() => {
		const map = new Map<string, number>();
		items.forEach((item, index) => map.set(item.id, index));
		return map;
	}, [items]);

	return (
		<div className="flex h-full min-h-0 flex-1 flex-col bg-background">
			<PageHeader
				title={compact ? m.library_title() : mediaPageTitle(search)}
				meta={[
					headerCount === 1
						? m.library_media_count_one()
						: m.library_media_count({ count: headerCount }),
				]}
				{...(compact
					? {
							back: {
								label: m.library_title(),
								onBack: () => void navigate({ to: "/library" }),
							},
						}
					: {
							extra: (
								<div className="flex items-center gap-2">
									<Input
										type="search"
										aria-label={m.library_media_search_placeholder()}
										placeholder={m.library_media_search_placeholder()}
										leadingIcon={<Search aria-hidden="true" />}
										value={queryInput}
										onValueChange={setQueryInput}
										className="w-56"
									/>
									<div
										role="group"
										aria-label={m.library_media_view_toggle()}
										className="flex items-center gap-1 touch:gap-2"
									>
										<IconButton
											label={m.library_media_view_grid()}
											icon={<LayoutGrid aria-hidden="true" />}
											pressed={viewMode === "grid"}
											onClick={() => setView("grid")}
										/>
										<IconButton
											label={m.library_media_view_list()}
											icon={<List aria-hidden="true" />}
											pressed={viewMode === "list"}
											onClick={() => setView("list")}
										/>
									</div>
								</div>
							),
						})}
				actions={compactActions}
			/>

			{compact ? (
				<MediaCompactHeaderFilters
					search={search}
					onUpdateSearch={updateSearch}
					onOpenStickers={() => void navigate({ to: "/library/stickers" })}
					onOpenMemories={() => void navigate({ to: "/library/memories" })}
				/>
			) : (
				<MediaDesktopToolbar
					search={search}
					chatOptions={chatOptions}
					chatSearch={chatSearch}
					chatTitleBySessionId={chatTitleBySessionId}
					models={facets?.models ?? []}
					onChatSearchChange={setChatSearch}
					onUpdateSearch={updateSearch}
				/>
			)}

			<div className="min-h-0 flex-1 overflow-y-auto px-4 py-5 sm:px-6">
				{listQuery.isPending ? (
					<Skeleton variant="tiles" count={8} label={m.library_media_loading()} />
				) : listQuery.isError ? (
					<ErrorState
						variant="block"
						title={m.library_media_error_title()}
						description={errorMessage(listQuery.error)}
						onRetry={() => void listQuery.refetch()}
					/>
				) : items.length === 0 ? (
					filtered ? (
						<EmptyState
							icon={<Search aria-hidden="true" />}
							title={m.library_media_filtered_empty_title()}
							description={m.library_media_filtered_empty_body()}
							action={
								<Button variant="secondary" onClick={clearAllFilters}>
									{m.library_media_clear_filters()}
								</Button>
							}
						/>
					) : (
						<EmptyState
							icon={<ImageIcon aria-hidden="true" />}
							title={m.library_media_empty_title()}
							description={m.library_media_empty_body()}
						/>
					)
				) : viewMode === "list" && !compact ? (
					<MediaListTable
						items={items}
						chatTitleBySessionId={chatTitleBySessionId}
						onOpen={(mediaId) =>
							void navigate({ params: { mediaId }, to: "/library/media/$mediaId" })
						}
					/>
				) : (
					<div className="flex flex-col gap-7 pb-20">
						{dayGroups.map((group) => (
							<section key={group.key} className="flex flex-col gap-3">
								<h2 className="text-sm font-semibold text-ink">{group.label}</h2>
								<div className="grid grid-cols-2 gap-3 sm:grid-cols-3 sm:gap-4 lg:grid-cols-4">
									{group.items.map((item) => {
										const index = flatIndexById.get(item.id) ?? 0;
										const chatTitle = item.latestOrigin?.conversationId
											? chatTitleBySessionId.get(item.latestOrigin.conversationId)
											: undefined;
										return (
											<MediaTile
												key={item.id}
												item={item}
												compact={compact}
												selected={selection.selectedSet.has(item.id)}
												selecting={selection.selectMode || selection.selectedIds.length > 0}
												{...(chatTitle === undefined ? {} : { chatTitle })}
												onOpen={() =>
													void navigate({
														params: { mediaId: item.id },
														to: "/library/media/$mediaId",
													})
												}
												onToggleSelect={(shiftKey) =>
													selection.toggleSelect(item.id, index, shiftKey)
												}
											/>
										);
									})}
								</div>
							</section>
						))}

						{listQuery.hasNextPage ? (
							<div ref={sentinelRef} className="flex justify-center py-2">
								<Button
									variant="secondary"
									loading={listQuery.isFetchingNextPage}
									onClick={() => void listQuery.fetchNextPage()}
								>
									{m.library_media_load_more()}
								</Button>
							</div>
						) : null}
					</div>
				)}
			</div>

			<SelectionBar
				count={selection.selectedIds.length}
				label={m.library_media_selection_label()}
				actions={selectionActions}
				onClear={selection.clearSelection}
			/>

			<MediaDeleteFlow
				mediaIds={selection.selectedIds}
				open={deleteOpen}
				onOpenChange={setDeleteOpen}
				onDeleted={() => selection.clearSelection()}
			/>

			<MediaSendDialog
				items={selection.selectedItems}
				open={sendOpen}
				onOpenChange={setSendOpen}
				onSent={() => selection.clearSelection()}
			/>
		</div>
	);
}
