"use client";

import {
	ListRow,
	SectionLabel,
	usePluginI18n,
	usePluginNavigation,
	usePluginRpc,
} from "@tsukaima/sdk/ui";
import { Activity, AudioLines, KeyRound, Mic, Settings2 } from "lucide-react";
import { useCallback, useEffect, useState, type MouseEvent } from "react";
import { SPEECH_SNAPSHOT_RPC } from "./manifest.ts";
import type { SpeechGenerationSnapshot } from "./rpc.ts";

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

	const linkProps = (panelId: string, subView?: string) => ({
		href: `#${panelId}${subView ? `:${subView}` : ""}`,
		onClick: (event: MouseEvent<HTMLAnchorElement>) => {
			event.preventDefault();
			navigateTo(panelId, subView);
		},
	});

	const profiles = snapshot?.profiles ?? [];

	return (
		<div className="space-y-3">
			<div>
				<SectionLabel>{t.t("sidebar_workspace")}</SectionLabel>
				<ul className="space-y-0.5">
					<ListRow
						variant="nav"
						selected={activePanel === "overview"}
						leading={<Activity aria-hidden="true" />}
						title={t.t("panel_overview_title")}
						render={<a {...linkProps("overview")} />}
					/>
					<ListRow
						variant="nav"
						selected={activePanel === "profiles" && activeSubView === ""}
						leading={<AudioLines aria-hidden="true" />}
						title={t.t("panel_profiles_title")}
						meta={profiles.length}
						render={<a {...linkProps("profiles", "")} />}
					/>
					<ListRow
						variant="nav"
						selected={activePanel === "tokens"}
						leading={<KeyRound aria-hidden="true" />}
						title={t.t("panel_tokens_title")}
						render={<a {...linkProps("tokens")} />}
					/>
					<ListRow
						variant="nav"
						selected={activePanel === "settings"}
						leading={<Settings2 aria-hidden="true" />}
						title={t.t("panel_settings_title")}
						render={<a {...linkProps("settings")} />}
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
							const isActive = activePanel === "profiles" && activeSubView === subView;
							return (
								<ListRow
									key={profile.id}
									variant="nav"
									selected={isActive}
									leading={<Mic aria-hidden="true" />}
									title={profile.name}
									render={<a {...linkProps("profiles", subView)} />}
								/>
							);
						})}
					</ul>
				)}
			</div>
		</div>
	);
}
