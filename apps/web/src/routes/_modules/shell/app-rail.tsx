"use client";

import { useQuery } from "@tanstack/react-query";
import { Link, useRouterState } from "@tanstack/react-router";
import { MonitorSmartphone, Search } from "lucide-react";
import { useMemo } from "react";
import { IconButton, Tooltip } from "@tsukaima/ui";
import { cn } from "@tsukaima/ui/lib/utils";
import { orpc } from "@/lib/api";
import { usePinnedPlugins } from "@/lib/pinned-plugins";
import { m } from "@/paraglide/messages";
import { pluginRailIcon } from "../../(system)/_modules/plugin-groups";
import { BOTTOM_DESTINATIONS, PRIMARY_DESTINATIONS, type Destination } from "./destinations";
import { PluginPanelIconGlyph } from "./plugin-icon";
import { useShellActions } from "./shell-navigation";

const RAIL_ITEM_BASE =
	"relative flex h-13 w-14 shrink-0 flex-col items-center justify-center gap-0.5 rounded-lg text-xs font-medium transition-colors duration-120 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring";
const RAIL_ACTIVE = "bg-card text-accent-ink shadow-raised";
const RAIL_INACTIVE = "text-muted-foreground hover:bg-hover hover:text-ink";

function formatInboxBadge(count: number): string {
	return count > 99 ? "99+" : String(count);
}

function RailDestinationLink({
	destination,
	pathname,
}: {
	readonly destination: Destination;
	readonly pathname: string;
}) {
	const Icon = destination.icon;
	const active = destination.match(pathname);
	const label = destination.label();
	const railLabel =
		destination.id === "workspace" ? m.shell_nav_workspace_rail() : label;
	const badge = destination.useBadge ? destination.useBadge() : 0;

	const link = (
		<Link
			{...destination.to}
			aria-current={active ? "page" : undefined}
			aria-label={railLabel !== label ? label : undefined}
			className={cn(RAIL_ITEM_BASE, active ? RAIL_ACTIVE : RAIL_INACTIVE)}
		>
			<Icon className="size-5 shrink-0" aria-hidden="true" />
			<span className="whitespace-nowrap">{railLabel}</span>
			{badge > 0 ? (
				<span
					aria-label={String(badge)}
					className="absolute top-1 right-1.5 grid h-4.5 min-w-4.5 place-items-center rounded-full bg-warning px-1 text-xs font-semibold text-background tabular-nums"
				>
					{formatInboxBadge(badge)}
				</span>
			) : null}
		</Link>
	);

	if (railLabel !== label) {
		return (
			<Tooltip content={label} side="right">
				{link}
			</Tooltip>
		);
	}
	return link;
}

/**
 * 64px labelled desktop navigation rail (IA-01..07, P-SH-07..10).
 * Owns its own vertical scroll so short viewports never scroll the outer shell (P-SH-24).
 */
export function AppRail() {
	const pathname = useRouterState({ select: (state) => state.location.pathname });
	const { openPalette } = useShellActions();
	const pluginsQuery = useQuery(orpc.admin.plugins.list.queryOptions());
	const pinnedIds = usePinnedPlugins();

	const pinnedPlugins = useMemo(() => {
		if (pluginsQuery.isError || pluginsQuery.isPending) return [];
		const list = pluginsQuery.data ?? [];
		return pinnedIds
			.map((id) => list.find((plugin) => plugin.id === id && plugin.enabled === 1))
			.filter((plugin): plugin is NonNullable<typeof plugin> => plugin !== undefined);
	}, [pinnedIds, pluginsQuery.data, pluginsQuery.isError, pluginsQuery.isPending]);

	const activePinnedId = pinnedPlugins.find(
		(plugin) =>
			pathname === `/plugins/${plugin.id}` || pathname.startsWith(`/plugins/${plugin.id}/`),
	)?.id;

	return (
		<nav
			aria-label={m.shell_main_nav()}
			className="scrollbar-hide flex h-full w-rail shrink-0 flex-col items-center gap-1 overflow-x-hidden overflow-y-auto border-r border-border bg-rail py-3"
		>
			<Tooltip content="Tsukaima" side="right">
				<Link
					to="/"
					aria-label="Tsukaima"
					className="mb-1 grid size-8 shrink-0 place-items-center rounded-lg focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
				>
					<img
						src="/brand/tsukaima-square.svg"
						alt=""
						className="size-8 rounded-lg"
						width={32}
						height={32}
					/>
				</Link>
			</Tooltip>

			<IconButton
				label={m.shell_search_tooltip()}
				icon={<Search className="size-5" aria-hidden="true" />}
				onClick={openPalette}
				className="h-11 w-14 shrink-0 rounded-lg text-muted-foreground hover:bg-hover hover:text-ink"
			/>

			<div className="flex w-full flex-col items-center gap-1">
				{PRIMARY_DESTINATIONS.map((destination) => (
					<RailDestinationLink
						key={destination.id}
						destination={destination}
						pathname={pathname}
					/>
				))}
			</div>

			<div className="mt-auto flex w-full shrink-0 flex-col items-center gap-1 pt-2">
				{pinnedPlugins.map((plugin) => {
					const active = activePinnedId === plugin.id;
					const shortLabel =
						plugin.id === "device-control" ? m.shell_plugin_devices_label() : plugin.name;
					return (
						<Tooltip key={plugin.id} content={plugin.name} side="right">
							<Link
								to="/plugins/$pluginId"
								params={{ pluginId: plugin.id }}
								aria-current={active ? "page" : undefined}
								aria-label={plugin.name}
								className={cn(RAIL_ITEM_BASE, active ? RAIL_ACTIVE : RAIL_INACTIVE)}
							>
								{plugin.id === "device-control" ? (
									<MonitorSmartphone className="size-5 shrink-0" aria-hidden="true" />
								) : (
									<PluginPanelIconGlyph
										className="size-5 shrink-0"
										icon={pluginRailIcon(plugin.id)}
									/>
								)}
								<span className="max-w-full truncate">{shortLabel}</span>
							</Link>
						</Tooltip>
					);
				})}

				{BOTTOM_DESTINATIONS.map((destination) => {
					const effectivePathname =
						destination.id === "plugins" && activePinnedId !== undefined ? "" : pathname;
					return (
						<RailDestinationLink
							key={destination.id}
							destination={destination}
							pathname={effectivePathname}
						/>
					);
				})}
			</div>
		</nav>
	);
}
