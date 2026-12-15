"use client";

import { cn, usePluginI18n, usePluginNavigation, usePluginRpc } from "@tsukaima/sdk/ui";
import { Activity, AudioLines, KeyRound, Mic, Settings2 } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { SPEECH_SNAPSHOT_RPC } from "./manifest.ts";
import type { SpeechGenerationSnapshot } from "./rpc.ts";

function navItemClass(active: boolean): string {
	return cn(
		"group flex w-full items-center gap-2 rounded-md px-2.5 py-1.5 text-left text-[12px] transition-colors",
		active
			? "bg-muted font-medium text-foreground"
			: "text-muted-foreground hover:bg-muted/50 hover:text-foreground",
	);
}

export function SpeechSidebar() {
	const t = usePluginI18n();
	const rpc = usePluginRpc();
	const navigation = usePluginNavigation();
	const [snapshot, setSnapshot] = useState<SpeechGenerationSnapshot | null>(null);

	const loadSnapshot = useCallback(async () => {
		try {
			const next = await rpc.call<SpeechGenerationSnapshot>(SPEECH_SNAPSHOT_RPC);
			if (next !== null && typeof next === "object" && Array.isArray(next.profiles)) {
				setSnapshot(next);
			}
		} catch {
			// Keep last known profiles if transient snapshot refresh fails.
		}
	}, [rpc]);

	useEffect(() => {
		void loadSnapshot();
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

	const profiles = snapshot?.profiles ?? [];

	return (
		<div className="space-y-4">
			<div>
				<div className="mb-1.5 px-2.5 text-[10px] font-medium uppercase tracking-[0.14em] text-muted-foreground">
					{t.t("sidebar_workspace")}
				</div>
				<div className="space-y-0.5">
					<button
						type="button"
						className={navItemClass(activePanel === "overview")}
						onClick={() => navigateTo("overview")}
					>
						<Activity className="size-3.5 shrink-0 opacity-75" />
						<span className="min-w-0 flex-1 truncate">{t.t("panel_overview_title")}</span>
					</button>
					<button
						type="button"
						className={navItemClass(activePanel === "profiles" && activeSubView === "")}
						onClick={() => navigateTo("profiles", "")}
					>
						<AudioLines className="size-3.5 shrink-0 opacity-75" />
						<span className="min-w-0 flex-1 truncate">{t.t("panel_profiles_title")}</span>
						<span className="font-mono text-[10px] tabular-nums text-muted-foreground">
							{profiles.length}
						</span>
					</button>
					<button
						type="button"
						className={navItemClass(activePanel === "tokens")}
						onClick={() => navigateTo("tokens")}
					>
						<KeyRound className="size-3.5 shrink-0 opacity-75" />
						<span className="min-w-0 flex-1 truncate">{t.t("panel_tokens_title")}</span>
					</button>
					<button
						type="button"
						className={navItemClass(activePanel === "settings")}
						onClick={() => navigateTo("settings")}
					>
						<Settings2 className="size-3.5 shrink-0 opacity-75" />
						<span className="min-w-0 flex-1 truncate">{t.t("panel_settings_title")}</span>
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
							const isActive = activePanel === "profiles" && activeSubView === subView;
							return (
								<button
									key={profile.id}
									type="button"
									className={navItemClass(isActive)}
									onClick={() => navigateTo("profiles", subView)}
								>
									<Mic className="size-3.5 shrink-0 opacity-65" />
									<span className="min-w-0 flex-1 truncate">{profile.name}</span>
								</button>
							);
						})}
					</div>
				)}
			</div>
		</div>
	);
}
