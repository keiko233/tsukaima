"use client";

import { Link } from "@tanstack/react-router";
import { ChevronLeft, Info, SlidersHorizontal } from "lucide-react";
import { Suspense, type ComponentType } from "react";
import type { PluginI18n } from "@tsukaima/sdk/i18n";
import {
	PluginPanelProvider,
	Skeleton,
	type PluginPanelContextValue,
	type ResolvedPluginUi,
} from "@tsukaima/sdk/ui";
import { ListRow, SectionLabel } from "@tsukaima/ui";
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
 */
export function PluginDetailSidebar({
	aboutViewId,
	activeView,
	configViewId,
	context,
	displayName,
	i18n,
	panelOwnsConfig,
	plugin,
	resolved,
	showPanels,
}: {
	readonly aboutViewId: string;
	readonly activeView: string;
	readonly configViewId: string;
	readonly context: PluginPanelContextValue;
	readonly displayName: string;
	readonly i18n: PluginI18n | null;
	readonly panelOwnsConfig: boolean;
	readonly plugin: PluginRow;
	readonly resolved: ResolvedPluginUi | null;
	readonly showPanels: boolean;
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
								title={m.plugins_about()}
								render={
									<Link
										to="/plugins/$pluginId"
										params={{ pluginId: plugin.id }}
										search={{ panel: aboutViewId }}
										replace
									/>
								}
							/>
						</ul>
					</div>
				</div>
			</nav>
		</SidebarFrame>
	);
}
