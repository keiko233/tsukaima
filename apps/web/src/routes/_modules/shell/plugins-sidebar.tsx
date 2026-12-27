"use client";

import { useQuery } from "@tanstack/react-query";
import { Link, useNavigate, useRouterState } from "@tanstack/react-router";
import { ChevronLeft, ChevronRight, Pin, Puzzle, Search } from "lucide-react";
import { Suspense, useCallback, useEffect, useMemo, useState, type ComponentType } from "react";
import {
	PluginPanelProvider,
	resolvePluginUi,
	Skeleton,
	type PluginNavigationApi,
	type PluginUiModuleDefinition,
	type ResolvedPluginUi,
} from "@tsukaima/sdk/ui";
import type { PluginI18n } from "@tsukaima/sdk/i18n";
import { IconButton } from "@tsukaima/ui/components/icon-button";
import { Input } from "@tsukaima/ui/components/input";
import { cn } from "@tsukaima/ui/lib/utils";
import { orpc, type PluginRow } from "@/lib/api";
import { togglePinnedPlugin, usePinnedPlugins } from "@/lib/pinned-plugins";
import { m } from "@/paraglide/messages";
import { getLocale } from "@/paraglide/runtime";
import { pluginUiLoader } from "@/plugins/registry";
import {
	isPluginPinnable,
	PLUGIN_SURFACE_ORDER,
	pluginProblem,
	pluginRailIcon,
	pluginSurface,
	pluginSurfaceLabel,
} from "../../(system)/_modules/plugin-groups";
import { PanelBoundary } from "../../(system)/_modules/plugin-detail-sections";
import { usePluginHostContext } from "../../(system)/_modules/use-plugin-host-context";
import { PluginPanelIconGlyph } from "./plugin-icon";
import { useShellActions } from "./shell-navigation";

interface LoadedPluginSidebar {
	readonly i18n: PluginI18n | null;
	readonly pluginId: string;
	readonly resolved: ResolvedPluginUi;
}

function StatusDot({ plugin }: { readonly plugin: PluginRow }) {
	const problem = pluginProblem(plugin);
	if (plugin.enabled !== 1) {
		return <span aria-hidden="true" className="size-1.5 shrink-0 rounded-full bg-sunk" />;
	}
	if (problem?.tone === "terra") {
		return <span aria-hidden="true" className="size-1.5 shrink-0 rounded-full bg-destructive" />;
	}
	if (problem?.tone === "amber") {
		return <span aria-hidden="true" className="size-1.5 shrink-0 rounded-full bg-warning" />;
	}
	return <span aria-hidden="true" className="size-1.5 shrink-0 rounded-full bg-success" />;
}

function CustomPluginSidebarHost({
	activePanelId,
	component: SidebarComponent,
	i18n,
	onNavigate,
	plugin,
	subView,
}: {
	readonly activePanelId: string | undefined;
	readonly component: ComponentType;
	readonly i18n: PluginI18n | null;
	readonly onNavigate: () => void;
	readonly plugin: PluginRow;
	readonly subView: string | undefined;
}) {
	const routerNavigate = useNavigate();

	const navigateTo = useCallback(
		(panelId: string, view?: string) => {
			void routerNavigate({
				params: { pluginId: plugin.id },
				replace: true,
				search: {
					panel: panelId,
					...(view === undefined ? {} : { view }),
				},
				to: "/plugins/$pluginId",
			});
			onNavigate();
		},
		[onNavigate, plugin.id, routerNavigate],
	);

	const setActivePanelId = useCallback(
		(panelId: string) => {
			navigateTo(panelId, undefined);
		},
		[navigateTo],
	);

	const setSubView = useCallback(
		(view: string | undefined) => {
			void routerNavigate({
				params: { pluginId: plugin.id },
				replace: true,
				search: {
					...(activePanelId === undefined ? {} : { panel: activePanelId }),
					...(view === undefined ? {} : { view }),
				},
				to: "/plugins/$pluginId",
			});
			onNavigate();
		},
		[activePanelId, onNavigate, plugin.id, routerNavigate],
	);

	const navigation = useMemo<PluginNavigationApi>(
		() => ({
			activePanelId,
			navigate: navigateTo,
			setActivePanelId,
			setSubView,
			subView,
		}),
		[activePanelId, navigateTo, setActivePanelId, setSubView, subView],
	);

	const { context } = usePluginHostContext({ i18n, navigation, plugin });

	return (
		<PanelBoundary pluginId={plugin.id}>
			<PluginPanelProvider value={context}>
				<Suspense fallback={<Skeleton className="h-32 w-full" />}>
					<SidebarComponent />
				</Suspense>
			</PluginPanelProvider>
		</PanelBoundary>
	);
}

export function PluginsSidebar({
	onNavigate,
	selectedPluginId,
}: {
	readonly onNavigate: () => void;
	readonly selectedPluginId?: string;
}) {
	const { openPalette } = useShellActions();
	const pluginsQuery = useQuery(orpc.admin.plugins.list.queryOptions());
	const pinnedIds = usePinnedPlugins();
	const [search, setSearch] = useState("");
	const [loaded, setLoaded] = useState<LoadedPluginSidebar | null>(null);
	const routeSearch = useRouterState({
		select: (state) => state.location.search as { readonly panel?: string; readonly view?: string },
	});

	const selectedPlugin = useMemo(
		() =>
			selectedPluginId === undefined
				? undefined
				: pluginsQuery.data?.find((item) => item.id === selectedPluginId),
		[pluginsQuery.data, selectedPluginId],
	);

	useEffect(() => {
		if (selectedPluginId === undefined) {
			setLoaded(null);
			return;
		}
		const loader = pluginUiLoader(selectedPluginId);
		if (loader === undefined) {
			setLoaded(null);
			return;
		}
		let cancelled = false;
		void loader()
			.then((mod) => {
				if (cancelled) return;
				const definition = (mod as { readonly default: PluginUiModuleDefinition }).default;
				const resolved = resolvePluginUi(selectedPluginId, definition);
				const i18n = definition.i18n === undefined ? null : definition.i18n.bind(getLocale());
				setLoaded({ i18n, pluginId: selectedPluginId, resolved });
			})
			.catch(() => {
				if (!cancelled) setLoaded(null);
			});
		return () => {
			cancelled = true;
		};
	}, [selectedPluginId]);

	const activeSidebar =
		loaded !== null &&
		selectedPlugin !== undefined &&
		loaded.pluginId === selectedPlugin.id &&
		selectedPlugin.kind !== "third-party" &&
		loaded.resolved.sidebar.mode !== "none"
			? loaded
			: null;

	const grouped = useMemo(() => {
		const query = search.trim().toLowerCase();
		return PLUGIN_SURFACE_ORDER.map((surface) => {
			const rows = (pluginsQuery.data ?? []).filter((plugin) => {
				if (pluginSurface(plugin) !== surface) return false;
				if (query.length === 0) return true;
				return plugin.id.toLowerCase().includes(query) || plugin.name.toLowerCase().includes(query);
			});
			return { rows, surface };
		}).filter((entry) => entry.rows.length > 0);
	}, [pluginsQuery.data, search]);

	if (activeSidebar !== null && selectedPlugin !== undefined) {
		const { i18n, resolved } = activeSidebar;
		const t = (key: string) => (i18n === null ? key : i18n.t(key));
		const title = i18n === null ? selectedPlugin.name : resolved.displayName(t);
		const isPinned = pinnedIds.includes(selectedPlugin.id);
		const currentPanelId = routeSearch.panel ?? resolved.panels[0]?.id;

		return (
			<nav aria-label={title} className="flex min-h-0 flex-1 flex-col">
				<div className="shrink-0 border-b border-border px-2.5 pt-3 pb-2.5">
					<div className="flex items-center gap-1">
						<Link
							to="/plugins"
							className="inline-flex h-7 items-center gap-1 rounded-md px-1.5 text-xs text-muted-foreground transition-colors hover:bg-hover hover:text-ink"
						>
							<ChevronLeft aria-hidden="true" className="size-3.5" />
							<span>{m.nav_plugins()}</span>
						</Link>
						<span className="flex-1" />
						{resolved.pinnable ? (
							<button
								type="button"
								aria-label={isPinned ? m.plugins_unpin() : m.plugins_pin()}
								aria-pressed={isPinned}
								title={isPinned ? m.plugins_unpin() : m.plugins_pin()}
								onClick={() => togglePinnedPlugin(selectedPlugin.id)}
								className={cn(
									"grid size-7 place-items-center rounded-md text-muted-foreground transition-colors hover:bg-hover hover:text-ink",
									isPinned && "bg-line2 text-ink",
								)}
							>
								<Pin aria-hidden="true" className="size-3.5" />
							</button>
						) : null}
					</div>
					<div className="mt-1.5 flex items-center gap-2 px-1.5">
						<StatusDot plugin={selectedPlugin} />
						<span className="min-w-0 flex-1 truncate text-base font-semibold text-ink">
							{title}
						</span>
					</div>
				</div>

				<div className="min-h-0 flex-1 overflow-y-auto px-2.5 py-3">
					{resolved.sidebar.mode === "custom" ? (
						<CustomPluginSidebarHost
							activePanelId={currentPanelId}
							component={resolved.sidebar.component}
							i18n={i18n}
							onNavigate={onNavigate}
							plugin={selectedPlugin}
							subView={routeSearch.view}
						/>
					) : (
						<ul className="space-y-px">
							{resolved.panels.map((panel) => {
								const active = panel.id === currentPanelId;
								return (
									<li key={panel.id}>
										<Link
											to="/plugins/$pluginId"
											params={{ pluginId: selectedPlugin.id }}
											search={{ panel: panel.id }}
											onClick={onNavigate}
											className={cn(
												"flex h-8 w-full items-center gap-2 rounded-md px-2.5 text-sm text-ink-soft transition-colors hover:bg-hover hover:text-ink",
												active && "bg-line2 font-medium text-ink",
											)}
										>
											<PluginPanelIconGlyph
												className="size-3.5 shrink-0 text-muted-foreground"
												icon={panel.icon}
											/>
											<span className="min-w-0 flex-1 truncate">{panel.title(t)}</span>
										</Link>
									</li>
								);
							})}
						</ul>
					)}
				</div>
			</nav>
		);
	}

	return (
		<nav aria-label={m.nav_plugins()} className="flex min-h-0 flex-1 flex-col px-2.5 py-4">
			<div className="flex shrink-0 items-center justify-between gap-2 px-2.5 pb-2.5">
				<h1 className="text-lg font-semibold text-ink">{m.nav_plugins()}</h1>
				<IconButton
					className="md:hidden"
					label={m.shell_search()}
					onClick={openPalette}
					size="sm"
					icon={<Search />}
				/>
			</div>
			<div className="shrink-0 px-1 pb-2.5">
				<Input aria-label={m.plugins_search_placeholder()} placeholder={m.plugins_search_placeholder()} value={search} onValueChange={setSearch} leadingIcon={<Search />} />
			</div>
			<div className="min-h-0 flex-1 overflow-y-auto">
				<Link
					to="/plugins"
					onClick={onNavigate}
					className={cn(
						"mb-1 flex h-8 w-full items-center gap-2 rounded-md px-2.5 text-sm text-ink-soft transition-colors hover:bg-hover hover:text-ink",
						selectedPluginId === undefined && "bg-line2 font-medium text-ink",
					)}
				>
					<Puzzle aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
					<span className="min-w-0 flex-1 truncate">{m.plugins_all_overview()}</span>
				</Link>

				{grouped.map(({ rows, surface }) => (
					<div key={surface} className="mt-3">
						<div className="px-2.5 pb-1 text-xs font-semibold tracking-wider text-muted-foreground uppercase">
							{pluginSurfaceLabel(surface)}
						</div>
						<ul className="space-y-px">
							{rows.map((plugin) => {
								const selected = selectedPluginId === plugin.id;
								const workbench = isPluginPinnable(plugin);
								return (
									<li key={plugin.id}>
										<Link
											to="/plugins/$pluginId"
											params={{ pluginId: plugin.id }}
											onClick={onNavigate}
											className={cn(
												"flex h-8 w-full items-center gap-2 rounded-md px-2.5 text-sm text-ink-soft transition-colors hover:bg-hover hover:text-ink",
												selected && "bg-line2 font-medium text-ink",
											)}
										>
											<StatusDot plugin={plugin} />
											<PluginPanelIconGlyph
												className="size-3.5 shrink-0 text-muted-foreground"
												icon={pluginRailIcon(plugin.id)}
											/>
											<span className="min-w-0 flex-1 truncate">{plugin.name}</span>
											{workbench ? (
												<ChevronRight aria-hidden="true" className="size-3.5 shrink-0 text-muted-foreground" />
											) : null}
										</Link>
									</li>
								);
							})}
						</ul>
					</div>
				))}
			</div>
		</nav>
	);
}
