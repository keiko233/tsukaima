"use client";

import {
	Button,
	EmptyState,
	Input,
	PluginPage,
	Spinner,
	StatGrid,
	cn,
	usePluginI18n,
	usePluginNavigation,
	usePluginRpc,
	usePluginToast,
} from "@tsukaima/sdk/ui";
import { pickBy } from "es-toolkit";
import { Pencil, RefreshCw, Search, Upload } from "lucide-react";
import pLimit from "p-limit";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { PackHeaderEditor, StickerInspector, StickerMediaPreview } from "./ui-inspector.tsx";
import { type ItemRow, type PackRow, type PreviewRow, rpcName, type StatsRow } from "./ui-types.ts";

type StatusFilter = "all" | "disabled" | "enabled";

export function StickerLibraryPanel() {
	const t = usePluginI18n();
	const rpc = usePluginRpc();
	const toast = usePluginToast();
	const navigation = usePluginNavigation();

	const [packs, setPacks] = useState<readonly PackRow[]>([]);
	const [items, setItems] = useState<readonly ItemRow[]>([]);
	const [stats, setStats] = useState<StatsRow | null>(null);
	const [previews, setPreviews] = useState<Record<string, string>>({});
	const [previewErrors, setPreviewErrors] = useState<Record<string, boolean>>({});
	const [loading, setLoading] = useState(false);
	const [searchQuery, setSearchQuery] = useState("");
	const [statusFilter, setStatusFilter] = useState<StatusFilter>("all");
	const [selectedItemId, setSelectedItemId] = useState<string | null>(null);
	const [editingPack, setEditingPack] = useState(false);
	const previewLoadingRef = useRef(new Set<string>());

	const refresh = useCallback(async () => {
		setLoading(true);
		try {
			const [packResult, itemResult, statsResult] = await Promise.all([
				rpc.call<{ packs: readonly PackRow[] }>(rpcName("packs.list")),
				rpc.call<{ items: readonly ItemRow[] }>(rpcName("items.list")),
				rpc.call<StatsRow>(rpcName("stats")),
			]);
			const nextPacks = packResult.packs ?? [];
			const nextItems = itemResult.items ?? [];
			setPacks(nextPacks);
			setItems(nextItems);
			setStats(statsResult);
			setPreviews((current) => {
				const ids = new Set(nextItems.map((item) => item.id));
				return pickBy(current, (_value, id) => ids.has(id)) as Record<string, string>;
			});
		} catch (error) {
			toast.error(t.t("load_failed"), String(error));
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

	useEffect(() => {
		setEditingPack(false);
	}, [selectedPackId, isUncategorizedView]);

	const packIds = useMemo(() => new Set(packs.map((pack) => pack.id)), [packs]);

	const visibleItems = useMemo(() => {
		const normalizedQuery = searchQuery.trim().toLowerCase();
		return items.filter((item) => {
			if (selectedPackId !== null && item.packId !== selectedPackId) {
				return false;
			}
			if (isUncategorizedView) {
				const isOrphan = !packIds.has(item.packId);
				const isUntagged =
					item.emotions.length === 0 &&
					item.keywords.length === 0 &&
					(item.semantic?.labels.length ?? 0) === 0;
				if (!isOrphan && !isUntagged) {
					return false;
				}
			}
			if (statusFilter === "enabled" && !item.enabled) return false;
			if (statusFilter === "disabled" && item.enabled) return false;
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
				if (!haystack.includes(normalizedQuery)) {
					return false;
				}
			}
			return true;
		});
	}, [items, isUncategorizedView, packIds, searchQuery, selectedPackId, statusFilter]);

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
		if (visibleItems.length > 0) {
			void loadPreviews(visibleItems.slice(0, 60));
		}
	}, [visibleItems, loadPreviews]);

	const selectedItem = useMemo(
		() => visibleItems.find((item) => item.id === selectedItemId) ?? null,
		[selectedItemId, visibleItems],
	);

	const navigateTo = (panelId: string, subView?: string) => {
		if (navigation.navigate !== undefined) {
			navigation.navigate(panelId, subView);
			return;
		}
		navigation.setActivePanelId(panelId);
		navigation.setSubView(subView);
	};

	const pageTitle = activePack
		? activePack.name
		: isUncategorizedView
			? t.t("uncategorized_section")
			: t.t("title");

	const pageDescription = activePack
		? t.t("pack_items", { count: String(visibleItems.length) })
		: isUncategorizedView
			? t.t("uncategorized_hint")
			: t.t("description");

	return (
		<PluginPage
			actions={
				<div className="flex flex-wrap items-center gap-2">
					{activePack !== null ? (
						<Button
							leadingIcon={<Pencil />}
							size="sm"
							variant={editingPack ? "primary" : "secondary"}
							onClick={() => setEditingPack((current) => !current)}
						>
							{editingPack ? t.t("pack_edit_done") : t.t("pack_edit_button")}
						</Button>
					) : null}
					<Button
						leadingIcon={<Upload />}
						size="sm"
						variant="secondary"
						onClick={() => navigateTo("import")}
					>
						{t.t("go_to_import")}
					</Button>
					<Button
						disabled={loading}
						leadingIcon={<RefreshCw />}
						loading={loading}
						size="sm"
						variant="ghost"
						onClick={() => void refresh()}
					>
						{t.t("refresh")}
					</Button>
				</div>
			}
			description={pageDescription}
			title={pageTitle}
		>
			{loading && stats === null ? (
				<div className="flex items-center border-t border-border pt-4">
					<Spinner label={t.t("loading_library")} />
				</div>
			) : null}

			{activePack === null && !isUncategorizedView && stats !== null ? (
				<StatGrid
					items={[
						{ label: t.t("stats_packs"), value: stats.packs },
						{ label: t.t("stats_items"), value: stats.items },
						{ label: t.t("stats_pending"), value: stats.pending },
						{ label: t.t("stats_usage"), value: stats.usage },
					]}
				/>
			) : null}

			{activePack !== null && editingPack ? (
				<PackHeaderEditor
					pack={activePack}
					onChanged={refresh}
					onDeleted={() => navigateTo("library", "")}
				/>
			) : null}

			<div className="flex flex-wrap items-center justify-between gap-3 border-y border-border/70 py-2.5">
				<div className="relative min-w-52 flex-1">
					<Search className="pointer-events-none absolute top-1/2 left-0 size-3.5 -translate-y-1/2 text-muted-foreground" />
					<Input
						aria-label={t.t("search_placeholder")}
						className="pl-5"
						placeholder={t.t("search_placeholder")}
						value={searchQuery}
						onChange={setSearchQuery}
					/>
				</div>
				<div className="flex items-center gap-1">
					{(["all", "enabled", "disabled"] as const).map((status) => (
						<button
							key={status}
							type="button"
							className={cn(
								"px-2.5 py-1 text-[11px] font-medium transition-colors",
								statusFilter === status
									? "bg-foreground text-background"
									: "text-muted-foreground hover:bg-muted/60 hover:text-foreground",
							)}
							onClick={() => setStatusFilter(status)}
						>
							{t.t(`filter_${status}`)}
						</button>
					))}
				</div>
			</div>

			{visibleItems.length === 0 ? (
				<EmptyState
					description={
						activePack !== null
							? t.t("pack_items_empty")
							: isUncategorizedView
								? t.t("uncategorized_empty")
								: t.t("packs_empty")
					}
					title={t.t("items_empty")}
				/>
			) : (
				<div className="grid gap-6 lg:grid-cols-[minmax(0,1fr)_320px] lg:items-start">
					<div className="grid grid-cols-3 gap-2.5 sm:grid-cols-4 md:grid-cols-5 xl:grid-cols-6">
						{visibleItems.map((item) => {
							const isSelected = selectedItem?.id === item.id;
							return (
								<button
									key={item.id}
									type="button"
									className={cn(
										"group relative flex aspect-square flex-col items-center justify-center overflow-hidden border p-2 transition-colors",
										isSelected
											? "border-foreground bg-muted/50 ring-1 ring-foreground"
											: "border-border/80 bg-muted/20 hover:border-foreground/50 hover:bg-muted/40",
										!item.enabled && "opacity-55",
									)}
									title={item.name}
									onClick={() =>
										setSelectedItemId((current) => (current === item.id ? null : item.id))
									}
								>
									<div className="flex h-full w-full items-center justify-center">
										<StickerMediaPreview
											dataBase64={previews[item.id]}
											failed={previewErrors[item.id] === true}
											item={item}
											size="sm"
										/>
									</div>
									{!item.enabled ? (
										<span className="absolute top-1 right-1 bg-background/90 px-1 py-0.5 text-[9px] font-medium text-muted-foreground">
											{t.t("item_disabled_short")}
										</span>
									) : null}
									<span className="sr-only">{item.name}</span>
								</button>
							);
						})}
					</div>

					{selectedItem !== null ? (
						<StickerInspector
							item={selectedItem}
							packs={packs}
							preview={previews[selectedItem.id]}
							previewFailed={previewErrors[selectedItem.id] === true}
							onChanged={refresh}
							onClose={() => setSelectedItemId(null)}
						/>
					) : (
						<div className="hidden border border-dashed border-border p-6 text-center text-[12px] text-muted-foreground lg:block">
							{t.t("inspector_empty")}
						</div>
					)}
				</div>
			)}
		</PluginPage>
	);
}
