"use client";

import {
	Button,
	Chip,
	ConfirmDialog,
	EmptyState,
	ErrorState,
	IconButton,
	Input,
	Menu,
	MenuContent,
	MenuItem,
	MenuSeparator,
	MenuTrigger,
	Spinner,
	cn,
	usePluginI18n,
	usePluginNavigation,
	usePluginRpc,
	usePluginToast,
	useUnsavedGuard,
} from "@tsukaima/sdk/ui";
import { pickBy } from "es-toolkit";
import { MoreHorizontal, Pencil, Search, Trash2, Upload } from "lucide-react";
import pLimit from "p-limit";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { StickerInspector, StickerMediaPreview } from "./ui-inspector.tsx";
import { PackEditDialog } from "./ui-pack-dialog.tsx";
import {
	emitStickerDataChanged,
	type ItemRow,
	type PackRow,
	type PreviewRow,
	rpcName,
} from "./ui-types.ts";

const MAX_GRID_TILES = 120;

export function StickerLibraryPanel() {
	const t = usePluginI18n();
	const rpc = usePluginRpc();
	const toast = usePluginToast();
	const navigation = usePluginNavigation();
	const unsavedGuard = useUnsavedGuard();

	const [packs, setPacks] = useState<readonly PackRow[]>([]);
	const [items, setItems] = useState<readonly ItemRow[]>([]);
	const [previews, setPreviews] = useState<Record<string, string>>({});
	const [previewErrors, setPreviewErrors] = useState<Record<string, boolean>>({});
	const [loading, setLoading] = useState(false);
	const [loadError, setLoadError] = useState<string | null>(null);
	const [searchQuery, setSearchQuery] = useState("");
	const [disabledOnly, setDisabledOnly] = useState(false);
	const [selectedItemId, setSelectedItemId] = useState<string | null>(null);
	const [editPackOpen, setEditPackOpen] = useState(false);
	const [deletePackOpen, setDeletePackOpen] = useState(false);
	const previewLoadingRef = useRef(new Set<string>());

	const refresh = useCallback(async () => {
		setLoading(true);
		setLoadError(null);
		try {
			const [packResult, itemResult] = await Promise.all([
				rpc.call<{ packs: readonly PackRow[] }>(rpcName("packs.list")),
				rpc.call<{ items: readonly ItemRow[] }>(rpcName("items.list")),
			]);
			const nextPacks = packResult.packs ?? [];
			const nextItems = itemResult.items ?? [];
			setPacks(nextPacks);
			setItems(nextItems);
			setPreviews((current) => {
				const ids = new Set(nextItems.map((item) => item.id));
				return pickBy(current, (_value, id) => ids.has(id)) as Record<string, string>;
			});
		} catch (error) {
			const msg = error instanceof Error ? error.message : String(error);
			setLoadError(msg);
			toast.error(t.t("load_failed"), msg);
		} finally {
			setLoading(false);
		}
	}, [rpc, t, toast]);

	useEffect(() => {
		void refresh();
	}, [refresh]);

	const activeSubView = navigation.subView ?? "";
	const selectedPackId = activeSubView.startsWith("pack:") ? activeSubView.slice(5) : null;
	const isUncategorizedView = activeSubView === "uncategorized";
	const activePack = useMemo(
		() => (selectedPackId !== null ? (packs.find((p) => p.id === selectedPackId) ?? null) : null),
		[packs, selectedPackId],
	);

	const packIds = useMemo(() => new Set(packs.map((pack) => pack.id)), [packs]);

	const visibleItems = useMemo(() => {
		const normalizedQuery = searchQuery.trim().toLowerCase();
		return items.filter((item) => {
			if (selectedPackId !== null && item.packId !== selectedPackId) return false;
			if (isUncategorizedView) {
				const isOrphan = !packIds.has(item.packId);
				const isUntagged =
					item.emotions.length === 0 &&
					item.keywords.length === 0 &&
					(item.semantic?.labels.length ?? 0) === 0;
				if (!isOrphan && !isUntagged) return false;
			}
			if (disabledOnly && item.enabled) return false;
			if (normalizedQuery.length > 0) {
				const haystack = [
					item.name,
					item.description,
					...item.keywords,
					...item.emotions,
					...(item.semantic?.labels ?? []),
				]
					.join(" ")
					.toLowerCase();
				if (!haystack.includes(normalizedQuery)) return false;
			}
			return true;
		});
	}, [disabledOnly, isUncategorizedView, items, packIds, searchQuery, selectedPackId]);

	const displayItems = useMemo(() => visibleItems.slice(0, MAX_GRID_TILES), [visibleItems]);

	const loadPreviews = useCallback(
		async (batch: readonly ItemRow[]) => {
			const pending = batch.filter(
				(item) =>
					item.mediaId.length > 0 &&
					previews[item.id] === undefined &&
					!previewLoadingRef.current.has(item.id),
			);
			if (pending.length === 0) return;
			const limit = pLimit(4);
			const loaded: Record<string, string> = {};
			const failed: Record<string, boolean> = {};
			await Promise.all(
				pending.map(async (item) => {
					previewLoadingRef.current.add(item.id);
					try {
						const preview = await limit(() =>
							rpc.call<PreviewRow>(rpcName("preview"), { itemId: item.id }),
						);
						loaded[item.id] = preview.dataBase64;
						failed[item.id] = false;
					} catch {
						failed[item.id] = true;
					} finally {
						previewLoadingRef.current.delete(item.id);
					}
				}),
			);
			if (Object.keys(loaded).length > 0) {
				setPreviews((current) => ({ ...current, ...loaded }));
			}
			if (Object.keys(failed).length > 0) {
				setPreviewErrors((current) => ({ ...current, ...failed }));
			}
		},
		[previews, rpc],
	);

	useEffect(() => {
		if (displayItems.length > 0) {
			void loadPreviews(displayItems.slice(0, 60));
		}
	}, [displayItems, loadPreviews]);

	const selectedItem = useMemo(
		() => visibleItems.find((item) => item.id === selectedItemId) ?? null,
		[selectedItemId, visibleItems],
	);

	const navigateTo = (panelId: string, subView?: string) => {
		const perform = () => {
			if (navigation.navigate !== undefined) {
				navigation.navigate(panelId, subView);
				return;
			}
			navigation.setActivePanelId(panelId);
			navigation.setSubView(subView);
		};
		unsavedGuard.run(perform);
	};

	const deletePack = async (): Promise<void> => {
		if (!activePack) return;
		try {
			await rpc.call(rpcName("packs.delete"), { confirm: true, packId: activePack.id });
			toast.success(t.t("delete_success"));
			emitStickerDataChanged();
			navigateTo("library", "");
			await refresh();
		} catch (error) {
			toast.error(t.t("delete_failed"), String(error));
			throw error;
		}
	};

	if (loadError !== null && items.length === 0) {
		return (
			<div className="p-6">
				<ErrorState
					variant="block"
					title={t.t("load_failed")}
					description={loadError}
					labels={{ retry: t.t("retry") }}
					onRetry={() => void refresh()}
				/>
			</div>
		);
	}

	return (
		<div className="flex min-h-0 flex-1 flex-col lg:flex-row">
			<div className="flex min-h-0 min-w-0 flex-1 flex-col">
				<div className="flex flex-wrap items-center gap-2 border-b border-border px-4 py-2.5 sm:px-6">
					<Chip
						selected={selectedPackId === null && !isUncategorizedView}
						count={items.length}
						onSelectedChange={() => navigateTo("library", "")}
					>
						{t.t("filter_all")}
					</Chip>

					{packs.map((pack) => {
						const isActive = selectedPackId === pack.id;
						return (
							<div key={pack.id} className="inline-flex items-center gap-0.5 touch:gap-2">
								<Chip
									selected={isActive}
									count={pack.itemCount}
									onSelectedChange={() => navigateTo("library", `pack:${pack.id}`)}
								>
									{pack.name}
								</Chip>
								{isActive ? (
									<Menu>
										<MenuTrigger
											render={
												<IconButton
													size="sm"
													label={t.t("pack_menu_label")}
													icon={<MoreHorizontal aria-hidden="true" />}
												/>
											}
										/>
										<MenuContent>
											<MenuItem
												icon={<Pencil aria-hidden="true" />}
												onSelect={() => setEditPackOpen(true)}
											>
												{t.t("pack_edit_button")}
											</MenuItem>
											<MenuSeparator />
											<MenuItem
												destructive
												icon={<Trash2 aria-hidden="true" />}
												onSelect={() => setDeletePackOpen(true)}
											>
												{t.t("delete_pack")}
											</MenuItem>
										</MenuContent>
									</Menu>
								) : null}
							</div>
						);
					})}

					<Chip
						selected={isUncategorizedView}
						onSelectedChange={() => navigateTo("library", "uncategorized")}
					>
						{t.t("sidebar_uncategorized")}
					</Chip>

					<Chip
						selected={disabledOnly}
						onSelectedChange={(next) => setDisabledOnly(next)}
					>
						{t.t("filter_disabled_only")}
					</Chip>

					<Input
						type="search"
						size="sm"
						aria-label={t.t("sticker_search_short")}
						placeholder={t.t("sticker_search_short")}
						leadingIcon={<Search aria-hidden="true" />}
						value={searchQuery}
						onValueChange={setSearchQuery}
						className="ms-auto w-56 max-w-full"
					/>
				</div>

				<div className="min-h-0 flex-1 overflow-y-auto px-4 py-5 sm:px-6">
					{loading && items.length === 0 ? (
						<div className="flex items-center justify-center py-12">
							<Spinner size={16} showLabel label={t.t("loading_library")} />
						</div>
					) : displayItems.length === 0 ? (
						<EmptyState
							title={t.t("items_empty")}
							description={
								activePack !== null
									? t.t("pack_items_empty")
									: isUncategorizedView
										? t.t("uncategorized_empty")
										: t.t("packs_empty")
							}
							action={
								<Button
									variant="primary"
									leadingIcon={<Upload aria-hidden="true" />}
									onClick={() => navigateTo("import")}
								>
									{t.t("tab_import")}
								</Button>
							}
						/>
					) : (
						<div className="grid grid-cols-[repeat(auto-fill,minmax(120px,1fr))] gap-3">
							{displayItems.map((item) => {
								const isSelected = selectedItem?.id === item.id;
								return (
									<Button
										key={item.id}
										variant="secondary"
										aria-pressed={isSelected}
										onClick={() => {
											if (isSelected) {
												unsavedGuard.run(() => setSelectedItemId(null));
												return;
											}
											unsavedGuard.run(() => setSelectedItemId(item.id));
										}}
										className={cn(
											"h-auto flex-col items-stretch justify-start gap-2 rounded-lg p-2 text-left font-normal touch:h-auto",
											isSelected && "border-accent-line bg-accent-soft",
											!item.enabled && "opacity-60",
										)}
									>
										<div className="flex aspect-square w-full items-center justify-center overflow-hidden rounded-md bg-sunk p-2">
											<StickerMediaPreview
												dataBase64={previews[item.id]}
												failed={previewErrors[item.id] === true}
												item={item}
												size="sm"
											/>
										</div>
										<div className="flex min-w-0 items-center justify-between gap-2 text-xs">
											<span className="truncate font-medium text-ink">{item.name}</span>
											<span className="shrink-0 text-muted-foreground tabular-nums">
												{item.enabled
													? item.useCount === 1
														? t.t("tile_uses_one")
														: t.t("tile_uses", { count: String(item.useCount) })
													: t.t("item_disabled_short")}
											</span>
										</div>
									</Button>
								);
							})}
						</div>
					)}
				</div>
			</div>

			{selectedItem !== null ? (
				<StickerInspector
					item={selectedItem}
					packs={packs}
					preview={previews[selectedItem.id]}
					previewFailed={previewErrors[selectedItem.id] === true}
					onChanged={refresh}
					onClose={() => unsavedGuard.run(() => setSelectedItemId(null))}
				/>
			) : null}

			{activePack !== null ? (
				<>
					<PackEditDialog
						open={editPackOpen}
						onOpenChange={setEditPackOpen}
						pack={activePack}
						onChanged={refresh}
						onDeleted={() => navigateTo("library", "")}
					/>
					<ConfirmDialog
						open={deletePackOpen}
						onOpenChange={setDeletePackOpen}
						title={t.t("pack_delete_title", { name: activePack.name })}
						description={
							activePack.itemCount === 1
								? t.t("pack_delete_body_one")
								: t.t("pack_delete_body", { count: String(activePack.itemCount) })
						}
						confirmLabel={t.t("delete_pack")}
						confirmIcon={<Trash2 aria-hidden="true" />}
						onConfirm={deletePack}
					/>
				</>
			) : null}
		</div>
	);
}
