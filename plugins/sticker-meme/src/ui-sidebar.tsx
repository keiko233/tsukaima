"use client";

import { Button, cn, usePluginI18n, usePluginNavigation, usePluginRpc } from "@tsukaima/sdk/ui";
import { CheckCircle2, FolderOpen, Layers, Settings2, Tag, Upload } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { type PackRow, rpcName, type StatsRow, STICKER_SIDEBAR_SYNC_EVENT } from "./ui-types.ts";

function navItemClass(active: boolean): string {
	return cn(
		"group flex h-auto w-full justify-start gap-2 rounded-md px-2.5 py-1.5 text-left text-xs font-normal",
		active
			? "bg-sunk font-medium text-ink"
			: "text-muted-foreground hover:bg-hover hover:text-ink",
	);
}

export function StickerSidebar() {
	const t = usePluginI18n();
	const rpc = usePluginRpc();
	const navigation = usePluginNavigation();
	const [packs, setPacks] = useState<readonly PackRow[]>([]);
	const [stats, setStats] = useState<StatsRow | null>(null);

	const loadSummary = useCallback(async () => {
		try {
			const [packResult, statsResult] = await Promise.all([
				rpc.call<{ packs: readonly PackRow[] }>(rpcName("packs.list")),
				rpc.call<StatsRow>(rpcName("stats")),
			]);
			setPacks(packResult.packs ?? []);
			setStats(statsResult);
		} catch {
			// Sidebar keeps last known state if transient refresh fails.
		}
	}, [rpc]);

	useEffect(() => {
		void loadSummary();
		const handleChanged = () => {
			void loadSummary();
		};
		if (typeof window !== "undefined") {
			window.addEventListener(STICKER_SIDEBAR_SYNC_EVENT, handleChanged);
			return () => {
				window.removeEventListener(STICKER_SIDEBAR_SYNC_EVENT, handleChanged);
			};
		}
		return undefined;
	}, [loadSummary]);

	const activePanel = navigation.activePanelId ?? "library";
	const activeSubView = navigation.subView ?? "";

	const navigateTo = (panelId: string, subView?: string) => {
		if (navigation.navigate !== undefined) {
			navigation.navigate(panelId, subView);
			return;
		}
		navigation.setActivePanelId(panelId);
		navigation.setSubView(subView);
	};

	const pendingCount = stats?.pending ?? 0;

	return (
		<div className="space-y-4">
			<div>
				<div className="mb-1.5 px-2.5 text-xs font-medium uppercase tracking-[0.14em] text-muted-foreground">
					{t.t("sidebar_workspace")}
				</div>
				<div className="space-y-0.5">
					<Button
						type="button"
						variant="ghost"
						size="sm"
						className={navItemClass(activePanel === "library" && activeSubView === "")}
						onClick={() => navigateTo("library", "")}
					>
						<Layers className="size-3.5 shrink-0 opacity-75" />
						<span className="min-w-0 flex-1 truncate">{t.t("sidebar_all_packs")}</span>
						{stats !== null ? (
							<span className="font-mono text-xs tabular-nums text-muted-foreground">
								{stats.items}
							</span>
						) : null}
					</Button>

					<Button
						type="button"
						variant="ghost"
						size="sm"
						className={navItemClass(activePanel === "candidates")}
						onClick={() => navigateTo("candidates")}
					>
						<CheckCircle2 className="size-3.5 shrink-0 opacity-75" />
						<span className="min-w-0 flex-1 truncate">{t.t("panel_review")}</span>
						{pendingCount > 0 ? (
							<span className="rounded-sm bg-ink px-1.5 py-0.5 font-mono text-xs font-medium tabular-nums text-background">
								{pendingCount}
							</span>
						) : null}
					</Button>

					<Button
						type="button"
						variant="ghost"
						size="sm"
						className={navItemClass(activePanel === "import")}
						onClick={() => navigateTo("import")}
					>
						<Upload className="size-3.5 shrink-0 opacity-75" />
						<span className="min-w-0 flex-1 truncate">{t.t("panel_import")}</span>
					</Button>

					<Button
						type="button"
						variant="ghost"
						size="sm"
						className={navItemClass(activePanel === "settings")}
						onClick={() => navigateTo("settings")}
					>
						<Settings2 className="size-3.5 shrink-0 opacity-75" />
						<span className="min-w-0 flex-1 truncate">{t.t("panel_settings")}</span>
					</Button>
				</div>
			</div>

			<div className="border-t border-border pt-3">
				<div className="mb-1.5 flex items-center justify-between px-2.5">
					<span className="text-xs font-medium uppercase tracking-[0.14em] text-muted-foreground">
						{t.t("sidebar_packs")}
					</span>
					<span className="font-mono text-xs tabular-nums text-muted-foreground">
						{packs.length}
					</span>
				</div>
				<div className="space-y-0.5">
					<Button
						type="button"
						variant="ghost"
						size="sm"
						className={navItemClass(activePanel === "library" && activeSubView === "uncategorized")}
						onClick={() => navigateTo("library", "uncategorized")}
					>
						<Tag className="size-3.5 shrink-0 opacity-70" />
						<span className="min-w-0 flex-1 truncate">{t.t("sidebar_uncategorized")}</span>
					</Button>

					{packs.map((pack) => {
						const targetSubView = `pack:${pack.id}`;
						const isActive = activePanel === "library" && activeSubView === targetSubView;
						return (
							<Button
								key={pack.id}
								type="button"
								variant="ghost"
								size="sm"
								className={navItemClass(isActive)}
								onClick={() => navigateTo("library", targetSubView)}
							>
								<span
									className={cn(
										"size-1.5 shrink-0 rounded-full",
										pack.enabled ? "bg-success" : "bg-sunk",
									)}
								/>
								<FolderOpen className="size-3.5 shrink-0 opacity-65" />
								<span className="min-w-0 flex-1 truncate">{pack.name}</span>
								<span className="font-mono text-xs tabular-nums text-muted-foreground">
									{pack.itemCount}
								</span>
							</Button>
						);
					})}
				</div>
			</div>
		</div>
	);
}
