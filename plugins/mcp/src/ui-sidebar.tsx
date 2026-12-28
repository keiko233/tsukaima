"use client";

import {
	IconButton,
	ListRow,
	StatusIcon,
	type StatusKey,
	usePluginI18n,
	usePluginNavigation,
	usePluginRpc,
} from "@tsukaima/sdk/ui";
import { Plus } from "lucide-react";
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

export const MCP_SERVERS_CHANGED_EVENT = "tsukaima:mcp-servers-changed";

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
		if (typeof globalThis.window === "undefined") return;
		const onChanged = () => {
			void loadServers();
		};
		globalThis.window.addEventListener(MCP_SERVERS_CHANGED_EVENT, onChanged);
		return () => globalThis.window.removeEventListener(MCP_SERVERS_CHANGED_EVENT, onChanged);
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
		<div className="space-y-2">
			<div className="flex items-center justify-between gap-2 px-2 pt-2 pb-1">
				<a
					{...linkProps("servers", "")}
					className="truncate text-lg font-semibold text-ink hover:text-accent-ink focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
				>
					{t.t("plugin_name")}
				</a>
				<IconButton
					label={t.t("panel_add")}
					icon={<Plus aria-hidden="true" />}
					size="sm"
					onClick={() => navigateTo("add")}
				/>
			</div>

			{servers.length === 0 ? (
				<p className="px-2 py-1 text-xs text-muted-foreground">{t.t("sidebar_no_servers")}</p>
			) : (
				<ul className="space-y-0.5">
					{servers.map((server) => {
						const subView = `server:${server.id}`;
						const isActive = activePanel === "servers" && activeSubView === subView;
						return (
							<ListRow
								key={server.id}
								variant="item"
								selected={isActive}
								title={server.name || server.id}
								description={t.t("tools_count", { count: server.tools.length })}
								status={<StatusIcon state={serverStatusKey(server.state)} size={14} />}
								render={<a {...linkProps("servers", subView)} />}
							/>
						);
					})}
				</ul>
			)}
		</div>
	);
}
