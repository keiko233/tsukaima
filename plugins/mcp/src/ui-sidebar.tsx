"use client";

import { cn, usePluginI18n, usePluginNavigation, usePluginRpc } from "@tsukaima/sdk/ui";
import { Plug, Plus, Server } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { MCP_PLUGIN_ID } from "./manifest.ts";

interface SidebarServerRow {
	readonly id: string;
	readonly name: string;
	readonly state: string;
	readonly tools: readonly unknown[];
}

function navItemClass(active: boolean): string {
	return cn(
		"group flex w-full items-center gap-2 rounded-md px-2.5 py-1.5 text-left text-[12px] transition-colors",
		active
			? "bg-muted font-medium text-foreground"
			: "text-muted-foreground hover:bg-muted/50 hover:text-foreground",
	);
}

export function McpSidebar() {
	const t = usePluginI18n();
	const rpc = usePluginRpc();
	const navigation = usePluginNavigation();
	const [servers, setServers] = useState<readonly SidebarServerRow[]>([]);

	const loadServers = useCallback(async () => {
		try {
			const res = await rpc.call<{ servers?: readonly SidebarServerRow[] }>(
				`${MCP_PLUGIN_ID}.list`,
			);
			setServers(res?.servers ?? []);
		} catch {
			// Keep last known servers if transient refresh fails.
		}
	}, [rpc]);

	useEffect(() => {
		void loadServers();
	}, [loadServers]);

	const activePanel = navigation.activePanelId ?? "servers";
	const activeSubView = navigation.subView ?? "";

	const navigateTo = (panelId: string, subView?: string) => {
		if (navigation.navigate !== undefined) {
			navigation.navigate(panelId, subView);
			return;
		}
		navigation.setActivePanelId(panelId);
		navigation.setSubView(subView);
	};

	return (
		<div className="space-y-4">
			<div>
				<div className="mb-1.5 px-2.5 text-[10px] font-medium uppercase tracking-[0.14em] text-muted-foreground">
					{t.t("sidebar_workspace")}
				</div>
				<div className="space-y-0.5">
					<button
						type="button"
						className={navItemClass(activePanel === "servers" && activeSubView === "")}
						onClick={() => navigateTo("servers", "")}
					>
						<Plug className="size-3.5 shrink-0 opacity-75" />
						<span className="min-w-0 flex-1 truncate">{t.t("servers")}</span>
						<span className="font-mono text-[10px] tabular-nums text-muted-foreground">
							{servers.length}
						</span>
					</button>
					<button
						type="button"
						className={navItemClass(activePanel === "add")}
						onClick={() => navigateTo("add")}
					>
						<Plus className="size-3.5 shrink-0 opacity-75" />
						<span className="min-w-0 flex-1 truncate">{t.t("panel_add")}</span>
					</button>
				</div>
			</div>

			<div className="border-t border-border/70 pt-3">
				<div className="mb-1.5 flex items-center justify-between px-2.5">
					<span className="text-[10px] font-medium uppercase tracking-[0.14em] text-muted-foreground">
						{t.t("sidebar_servers")}
					</span>
					<span className="font-mono text-[10px] tabular-nums text-muted-foreground">
						{servers.length}
					</span>
				</div>
				{servers.length === 0 ? (
					<div className="px-2.5 py-1 text-[11px] text-muted-foreground">
						{t.t("sidebar_no_servers")}
					</div>
				) : (
					<div className="space-y-0.5">
						{servers.map((server) => {
							const subView = `server:${server.id}`;
							const isActive = activePanel === "servers" && activeSubView === subView;
							const dotClass =
								server.state === "connected"
									? "bg-emerald-500"
									: server.state === "error" || server.state === "auth_required"
										? "bg-amber-500"
										: "bg-muted-foreground/35";
							return (
								<button
									key={server.id}
									type="button"
									className={navItemClass(isActive)}
									onClick={() => navigateTo("servers", subView)}
								>
									<span className={cn("size-1.5 shrink-0 rounded-full", dotClass)} />
									<Server className="size-3.5 shrink-0 opacity-65" />
									<span className="min-w-0 flex-1 truncate">{server.name || server.id}</span>
									<span className="font-mono text-[10px] tabular-nums text-muted-foreground">
										{server.tools.length}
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
