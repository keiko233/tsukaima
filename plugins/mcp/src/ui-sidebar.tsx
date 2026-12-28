"use client";

import {
	ListRow,
	SectionLabel,
	StatusIcon,
	type StatusKey,
	usePluginI18n,
	usePluginNavigation,
	usePluginRpc,
} from "@tsukaima/sdk/ui";
import { Plug, Plus, Server } from "lucide-react";
import { useCallback, useEffect, useState, type MouseEvent } from "react";
import { MCP_PLUGIN_ID } from "./manifest.ts";

interface SidebarServerRow {
	readonly id: string;
	readonly name: string;
	readonly state: string;
	readonly tools: readonly unknown[];
}

function serverStatusKey(state: string): StatusKey {
	if (state === "connected") return "on";
	if (state === "error") return "bad";
	if (state === "connecting") return "run";
	if (state === "auth_required") return "wait";
	if (state === "disconnected") return "off";
	return "unknown";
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

	const linkProps = (panelId: string, subView?: string) => ({
		href: `#${panelId}${subView ? `:${subView}` : ""}`,
		onClick: (event: MouseEvent<HTMLAnchorElement>) => {
			event.preventDefault();
			navigateTo(panelId, subView);
		},
	});

	return (
		<div className="space-y-3">
			<div>
				<SectionLabel>{t.t("sidebar_workspace")}</SectionLabel>
				<ul className="space-y-0.5">
					<ListRow
						variant="nav"
						selected={activePanel === "servers" && activeSubView === ""}
						leading={<Plug aria-hidden="true" />}
						title={t.t("servers")}
						meta={servers.length}
						render={<a {...linkProps("servers", "")} />}
					/>
					<ListRow
						variant="nav"
						selected={activePanel === "add"}
						leading={<Plus aria-hidden="true" />}
						title={t.t("panel_add")}
						render={<a {...linkProps("add")} />}
					/>
				</ul>
			</div>

			<div className="border-t border-border pt-1">
				<SectionLabel count={servers.length}>{t.t("sidebar_servers")}</SectionLabel>
				{servers.length === 0 ? (
					<p className="px-3 py-1 text-xs text-muted-foreground">
						{t.t("sidebar_no_servers")}
					</p>
				) : (
					<ul className="space-y-0.5">
						{servers.map((server) => {
							const subView = `server:${server.id}`;
							const isActive = activePanel === "servers" && activeSubView === subView;
							return (
								<ListRow
									key={server.id}
									variant="nav"
									selected={isActive}
									leading={<Server aria-hidden="true" />}
									title={server.name || server.id}
									meta={server.tools.length}
									status={<StatusIcon state={serverStatusKey(server.state)} size={14} />}
									render={<a {...linkProps("servers", subView)} />}
								/>
							);
						})}
					</ul>
				)}
			</div>
		</div>
	);
}
