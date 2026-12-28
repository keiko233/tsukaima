"use client";

import { Link } from "@tanstack/react-router";
import { ChevronLeft, Info, Pin, RefreshCw, SlidersHorizontal } from "lucide-react";
import { Suspense, type ComponentType } from "react";
import type { PluginI18n } from "@tsukaima/sdk/i18n";
import {
	PluginPanelProvider,
	Skeleton,
	type PluginPanelContextValue,
	type ResolvedPluginUi,
} from "@tsukaima/sdk/ui";
import { ListRow, SectionLabel, Switch, Tabs, TabsList, TabsTrigger } from "@tsukaima/ui";
import type { PluginRow } from "@/lib/api";
import { m } from "@/paraglide/messages";
import { PluginPanelIconGlyph } from "../../_modules/shell/plugin-icon";
import { SidebarFrame } from "../../_modules/shell/sidebar-frame";
import { PanelBoundary } from "./plugin-detail-sections";

function CustomSidebarContent({
	component: SidebarComponent,
	context,
	pluginId,
}: {
	readonly component: ComponentType;
	readonly context: PluginPanelContextValue;
	readonly pluginId: string;
}) {
	return (
		<PanelBoundary pluginId={pluginId}>
			<PluginPanelProvider value={context}>
				<Suspense fallback={<Skeleton className="h-32 w-full" />}>
					<SidebarComponent />
				</Suspense>
			</PluginPanelProvider>
		</PanelBoundary>
	);
}

/**
 * Desktop sidebar for an open plugin page (IA-16, PluginDetail board):
 * back link to /plugins, plugin custom sidebar (or panel nav rows), and About / Config links.
 * When `showSelfFramedControls` is true (outer header hidden for self-framed fullbleed workbenches),
 * enable Switch, pin, and refresh also stay reachable in the "About this plugin" section.
 */
export function PluginDetailSidebar({
	aboutViewId,
	activeView,
	configViewId,
	context,
	disconnected = false,
	displayName,
	enabled = true,
	i18n,
	isPinned = false,
	onRefresh,
	onToggleEnabled,
	onTogglePin,
	panelOwnsConfig,
	pinnable = false,
	plugin,
	resolved,
	showPanels,
	showSelfFramedControls = false,
	toggling = false,
}: {
	readonly aboutViewId: string;
	readonly activeView: string;
	readonly configViewId: string;
	readonly context: PluginPanelContextValue;
	readonly disconnected?: boolean;
	readonly displayName: string;
	readonly enabled?: boolean;
	readonly i18n: PluginI18n | null;
	readonly isPinned?: boolean;
	readonly onRefresh?: () => void;
	readonly onToggleEnabled?: (enabled: boolean) => void;
	readonly onTogglePin?: () => void;
	readonly panelOwnsConfig: boolean;
	readonly pinnable?: boolean;
	readonly plugin: PluginRow;
	readonly resolved: ResolvedPluginUi | null;
	readonly showPanels: boolean;
	readonly showSelfFramedControls?: boolean;
	readonly toggling?: boolean;
}) {
	const t = (key: string) => (i18n === null ? key : i18n.t(key));
	const hasCustomSidebar =
		showPanels &&
		plugin.enabled === 1 &&
		resolved !== null &&
		resolved.sidebar.mode === "custom";
	const hasPanelList =
		showPanels &&
		resolved !== null &&
		resolved.sidebar.mode !== "custom" &&
		resolved.panels.length > 0;

	return (
		<SidebarFrame label={displayName} mobile={false} visible>
			<nav aria-label={displayName} className="flex min-h-0 flex-1 flex-col">
				<div className="shrink-0 px-2 pt-3 pb-1">
					<Link
						to="/plugins"
						className="inline-flex h-7 items-center gap-1 rounded-md px-2 text-xs font-medium text-muted-foreground transition-colors duration-120 hover:bg-hover hover:text-ink focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
					>
						<ChevronLeft aria-hidden="true" className="size-3.5" />
						<span>{m.plugins_back_to_list()}</span>
					</Link>
				</div>

				<div className="min-h-0 flex-1 overflow-y-auto px-2 pb-3">
					{hasCustomSidebar && resolved.sidebar.mode === "custom" ? (
						<CustomSidebarContent
							component={resolved.sidebar.component}
							context={context}
							pluginId={plugin.id}
						/>
					) : (
						<>
							<div className="px-2 pt-2 pb-1.5 text-lg font-semibold text-ink">
								{displayName}
							</div>
							{hasPanelList ? (
								<ul className="space-y-0.5">
									{resolved.panels.map((panel) => {
										const selected = activeView === panel.id;
										return (
											<ListRow
												key={panel.id}
												variant="nav"
												selected={selected}
												leading={<PluginPanelIconGlyph icon={panel.icon} />}
												title={panel.title(t)}
												render={
													<Link
														to="/plugins/$pluginId"
														params={{ pluginId: plugin.id }}
														search={{ panel: panel.id }}
														replace
													/>
												}
											/>
										);
									})}
								</ul>
							) : null}
						</>
					)}

					<div className="mt-3 border-t border-border pt-1">
						<SectionLabel>{m.plugins_about()}</SectionLabel>
						<ul className="space-y-0.5">
							{showSelfFramedControls && onToggleEnabled !== undefined ? (
								<li className="flex h-9 items-center justify-between gap-2 px-2.5 text-sm text-ink-soft">
									<span>{m.plugins_enable()}</span>
									<Switch
										aria-label={`${m.plugins_enable()} ${displayName}`}
										checked={enabled}
										disabled={disconnected || toggling}
										loading={toggling}
										onCheckedChange={onToggleEnabled}
									/>
								</li>
							) : null}
							{!panelOwnsConfig ? (
								<ListRow
									variant="nav"
									selected={activeView === configViewId}
									leading={<SlidersHorizontal aria-hidden="true" />}
									title={m.plugins_config_title()}
									render={
										<Link
											to="/plugins/$pluginId"
											params={{ pluginId: plugin.id }}
											search={{ panel: configViewId }}
											replace
										/>
									}
								/>
							) : null}
							<ListRow
								variant="nav"
								selected={activeView === aboutViewId}
								leading={<Info aria-hidden="true" />}
								title={m.plugins_about_link()}
								render={
									<Link
										to="/plugins/$pluginId"
										params={{ pluginId: plugin.id }}
										search={{ panel: aboutViewId }}
										replace
									/>
								}
							/>
							{showSelfFramedControls && pinnable && onTogglePin !== undefined ? (
								<ListRow
									variant="nav"
									selected={isPinned}
									leading={<Pin aria-hidden="true" />}
									title={isPinned ? m.plugins_unpin() : m.plugins_pin()}
									render={
										<a
											href="#pin"
											onClick={(event) => {
												event.preventDefault();
												onTogglePin();
											}}
										/>
									}
								/>
							) : null}
							{showSelfFramedControls && onRefresh !== undefined ? (
								<ListRow
									variant="nav"
									leading={<RefreshCw aria-hidden="true" />}
									title={m.plugins_refresh_status()}
									render={
										<a
											href="#refresh"
											aria-disabled={disconnected || undefined}
											onClick={(event) => {
												event.preventDefault();
												if (!disconnected) onRefresh();
											}}
										/>
									}
								/>
							) : null}
						</ul>
					</div>
				</div>
			</nav>
		</SidebarFrame>
	);
}

/** Compact-viewport tab strip for switching plugin panels, Config, and About. */
export function PluginDetailMobileTabs({
	aboutViewId,
	activeView,
	configViewId,
	displayName,
	onSelectView,
	panelOwnsConfig,
	panels,
	showPanels,
	translate,
}: {
	readonly aboutViewId: string;
	readonly activeView: string;
	readonly configViewId: string;
	readonly displayName: string;
	readonly onSelectView: (panelId: string) => void;
	readonly panelOwnsConfig: boolean;
	readonly panels: readonly { readonly id: string; readonly title: (t: (key: string) => string) => string }[];
	readonly showPanels: boolean;
	readonly translate: (key: string) => string;
}) {
	return (
		<div className="shrink-0 border-b border-border px-4">
			<Tabs value={activeView} onValueChange={onSelectView}>
				<TabsList aria-label={displayName} className="border-b-0">
					{showPanels
						? panels.map((panel) => (
								<TabsTrigger key={panel.id} value={panel.id}>
									{panel.title(translate)}
								</TabsTrigger>
							))
						: null}
					{!panelOwnsConfig ? (
						<TabsTrigger value={configViewId}>{m.plugins_config_title()}</TabsTrigger>
					) : null}
					<TabsTrigger value={aboutViewId}>{m.plugins_about()}</TabsTrigger>
				</TabsList>
			</Tabs>
		</div>
	);
}
