"use client";

import { cn, usePluginConfig, usePluginI18n, usePluginNavigation } from "@tsukaima/sdk/ui";
import { Cpu, Layers, SlidersHorizontal, Terminal } from "lucide-react";

interface SidebarProfileSummary {
	readonly enabled?: boolean;
	readonly id: string;
	readonly name?: string;
}

function navItemClass(active: boolean): string {
	return cn(
		"group flex w-full items-center gap-2 rounded-md px-2.5 py-1.5 text-left text-[12px] transition-colors",
		active
			? "bg-muted font-medium text-foreground"
			: "text-muted-foreground hover:bg-muted/50 hover:text-foreground",
	);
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

	return (
		<div className="space-y-4">
			<div>
				<div className="mb-1.5 px-2.5 text-[10px] font-medium uppercase tracking-[0.14em] text-muted-foreground">
					{t.t("sidebar_workspace")}
				</div>
				<div className="space-y-0.5">
					<button
						type="button"
						className={navItemClass(activePanel === "runtimes")}
						onClick={() => navigateTo("runtimes")}
					>
						<Terminal className="size-3.5 shrink-0 opacity-75" />
						<span className="min-w-0 flex-1 truncate">{t.t("panel_runtimes")}</span>
					</button>
					<button
						type="button"
						className={navItemClass(activePanel === "profiles" && activeSubView === "")}
						onClick={() => navigateTo("profiles", "")}
					>
						<SlidersHorizontal className="size-3.5 shrink-0 opacity-75" />
						<span className="min-w-0 flex-1 truncate">{t.t("panel_profiles")}</span>
						<span className="font-mono text-[10px] tabular-nums text-muted-foreground">
							{profiles.length}
						</span>
					</button>
					<button
						type="button"
						className={navItemClass(activePanel === "models")}
						onClick={() => navigateTo("models")}
					>
						<Layers className="size-3.5 shrink-0 opacity-75" />
						<span className="min-w-0 flex-1 truncate">{t.t("panel_models")}</span>
					</button>
				</div>
			</div>

			<div className="border-t border-border/70 pt-3">
				<div className="mb-1.5 flex items-center justify-between px-2.5">
					<span className="text-[10px] font-medium uppercase tracking-[0.14em] text-muted-foreground">
						{t.t("sidebar_profiles")}
					</span>
					<span className="font-mono text-[10px] tabular-nums text-muted-foreground">
						{profiles.length}
					</span>
				</div>
				{profiles.length === 0 ? (
					<div className="px-2.5 py-1 text-[11px] text-muted-foreground">
						{t.t("sidebar_no_profiles")}
					</div>
				) : (
					<div className="space-y-0.5">
						{profiles.map((profile) => {
							const subView = `profile:${profile.id}`;
							const isActive =
								(activePanel === "profiles" || activePanel === "models") &&
								activeSubView === subView;
							return (
								<button
									key={profile.id}
									type="button"
									className={navItemClass(isActive)}
									onClick={() =>
										navigateTo(activePanel === "models" ? "models" : "profiles", subView)
									}
								>
									<span
										className={cn(
											"size-1.5 shrink-0 rounded-full",
											profile.enabled !== false ? "bg-emerald-500" : "bg-muted-foreground/35",
										)}
									/>
									<Cpu className="size-3.5 shrink-0 opacity-65" />
									<span className="min-w-0 flex-1 truncate">{profile.name || profile.id}</span>
								</button>
							);
						})}
					</div>
				)}
			</div>
		</div>
	);
}
