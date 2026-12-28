"use client";

import {
	ListRow,
	SectionLabel,
	StatusIcon,
	usePluginConfig,
	usePluginI18n,
	usePluginNavigation,
} from "@tsukaima/sdk/ui";
import { Cpu, Layers, SlidersHorizontal, Terminal } from "lucide-react";
import type { MouseEvent } from "react";

interface SidebarProfileSummary {
	readonly enabled?: boolean;
	readonly id: string;
	readonly name?: string;
}

export function AcpSidebar() {
	const t = usePluginI18n();
	const config = usePluginConfig();
	const navigation = usePluginNavigation();

	const rawProfiles = config.value.profiles;
	const profiles: readonly SidebarProfileSummary[] = Array.isArray(rawProfiles)
		? rawProfiles.filter(
				(item): item is SidebarProfileSummary =>
					item !== null &&
					typeof item === "object" &&
					typeof (item as { id?: unknown }).id === "string",
			)
		: [];

	const activePanel = navigation.activePanelId ?? "runtimes";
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
						selected={activePanel === "runtimes"}
						leading={<Terminal aria-hidden="true" />}
						title={t.t("panel_runtimes")}
						render={<a {...linkProps("runtimes")} />}
					/>
					<ListRow
						variant="nav"
						selected={activePanel === "profiles" && activeSubView === ""}
						leading={<SlidersHorizontal aria-hidden="true" />}
						title={t.t("panel_profiles")}
						meta={profiles.length}
						render={<a {...linkProps("profiles", "")} />}
					/>
					<ListRow
						variant="nav"
						selected={activePanel === "models"}
						leading={<Layers aria-hidden="true" />}
						title={t.t("panel_models")}
						render={<a {...linkProps("models")} />}
					/>
				</ul>
			</div>

			<div className="border-t border-border pt-1">
				<SectionLabel count={profiles.length}>{t.t("sidebar_profiles")}</SectionLabel>
				{profiles.length === 0 ? (
					<p className="px-3 py-1 text-xs text-muted-foreground">
						{t.t("sidebar_no_profiles")}
					</p>
				) : (
					<ul className="space-y-0.5">
						{profiles.map((profile) => {
							const subView = `profile:${profile.id}`;
							const isActive =
								(activePanel === "profiles" || activePanel === "models") &&
								activeSubView === subView;
							return (
								<ListRow
									key={profile.id}
									variant="nav"
									selected={isActive}
									leading={<Cpu aria-hidden="true" />}
									title={profile.name || profile.id}
									status={
										<StatusIcon
											state={profile.enabled !== false ? "on" : "off"}
											size={14}
										/>
									}
									render={
										<a
											{...linkProps(
												activePanel === "models" ? "models" : "profiles",
												subView,
											)}
										/>
									}
								/>
							);
						})}
					</ul>
				)}
			</div>
		</div>
	);
}
