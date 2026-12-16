"use client";

import { cn, usePluginI18n, usePluginNavigation, usePluginRpc } from "@tsukaima/sdk/ui";
import { Cable, KeyRound, Monitor, ShieldCheck } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import type { DeviceControlSnapshot } from "./config.ts";
import { DEVICE_SNAPSHOT_RPC } from "./manifest.ts";
import {
	getCachedDeviceSnapshot,
	publishDeviceSnapshot,
	subscribeDeviceSnapshot,
} from "./ui-snapshot-store.ts";

function navItemClass(active: boolean): string {
	return cn(
		"group flex w-full items-center gap-2 rounded-md px-2.5 py-1.5 text-left text-[12px] transition-colors",
		active
			? "bg-muted font-medium text-foreground"
			: "text-muted-foreground hover:bg-muted/50 hover:text-foreground",
	);
}

export function DeviceControlSidebar() {
	const t = usePluginI18n();
	const rpc = usePluginRpc();
	const navigation = usePluginNavigation();
	const [snapshot, setSnapshot] = useState<DeviceControlSnapshot | null>(() =>
		getCachedDeviceSnapshot(),
	);

	const loadSnapshot = useCallback(async () => {
		try {
			const next = await rpc.call<DeviceControlSnapshot>(DEVICE_SNAPSHOT_RPC);
			if (next !== null && typeof next === "object" && Array.isArray(next.nodes)) {
				setSnapshot(next);
				publishDeviceSnapshot(next);
			}
		} catch {
			// Keep last known targets if transient snapshot refresh fails.
		}
	}, [rpc]);

	useEffect(() => {
		const unsubscribe = subscribeDeviceSnapshot((next) => setSnapshot(next));
		void loadSnapshot();
		return unsubscribe;
	}, [loadSnapshot]);

	const activePanel = navigation.activePanelId ?? "overview";
	const activeSubView = navigation.subView ?? "";

	const navigateTo = (panelId: string, subView?: string) => {
		if (navigation.navigate !== undefined) {
			navigation.navigate(panelId, subView);
			return;
		}
		navigation.setActivePanelId(panelId);
		navigation.setSubView(subView);
	};

	const allTargets = (snapshot?.nodes ?? []).flatMap((node) =>
		node.targets.map((target) => ({ nodeId: node.nodeId, nodeName: node.nodeName, target })),
	);

	return (
		<div className="space-y-4">
			<div>
				<div className="mb-1.5 px-2.5 text-[10px] font-medium uppercase tracking-[0.14em] text-muted-foreground">
					{t.t("sidebar_workspace")}
				</div>
				<div className="space-y-0.5">
					<button
						type="button"
						className={navItemClass(activePanel === "overview" && activeSubView === "")}
						onClick={() => navigateTo("overview", "")}
					>
						<Monitor className="size-3.5 shrink-0 opacity-75" />
						<span className="min-w-0 flex-1 truncate">{t.t("sidebar_all_targets")}</span>
						<span className="font-mono text-[10px] tabular-nums text-muted-foreground">
							{allTargets.length}
						</span>
					</button>
					<button
						type="button"
						className={navItemClass(activePanel === "bridges")}
						onClick={() => navigateTo("bridges")}
					>
						<Cable className="size-3.5 shrink-0 opacity-75" />
						<span className="min-w-0 flex-1 truncate">{t.t("panel_bridges")}</span>
					</button>
					<button
						type="button"
						className={navItemClass(activePanel === "tokens")}
						onClick={() => navigateTo("tokens")}
					>
						<KeyRound className="size-3.5 shrink-0 opacity-75" />
						<span className="min-w-0 flex-1 truncate">{t.t("panel_tokens")}</span>
					</button>
					<button
						type="button"
						className={navItemClass(activePanel === "settings")}
						onClick={() => navigateTo("settings")}
					>
						<ShieldCheck className="size-3.5 shrink-0 opacity-75" />
						<span className="min-w-0 flex-1 truncate">{t.t("panel_settings")}</span>
					</button>
				</div>
			</div>

			<div className="border-t border-border/70 pt-3">
				<div className="mb-1.5 flex items-center justify-between px-2.5">
					<span className="text-[10px] font-medium uppercase tracking-[0.14em] text-muted-foreground">
						{t.t("sidebar_live_targets")}
					</span>
					<span className="font-mono text-[10px] tabular-nums text-muted-foreground">
						{allTargets.length}
					</span>
				</div>
				{allTargets.length === 0 ? (
					<div className="px-2.5 py-1 text-[11px] text-muted-foreground">
						{t.t("sidebar_no_targets")}
					</div>
				) : (
					<div className="space-y-0.5">
						{allTargets.map(({ nodeId, target }) => {
							const subView = `target:${target.targetId}`;
							const isActive = activePanel === "overview" && activeSubView === subView;
							return (
								<button
									key={`${nodeId}:${target.targetId}`}
									type="button"
									className={navItemClass(isActive)}
									onClick={() => navigateTo("overview", subView)}
								>
									<span className="size-1.5 shrink-0 rounded-full bg-emerald-500" />
									<span className="min-w-0 flex-1 truncate">{target.label || target.targetId}</span>
									<span className="font-mono text-[10px] uppercase text-muted-foreground">
										{target.platform}
									</span>
								</button>
							);
						})}
					</div>
				)}
			</div>
		</div>
	);
}
