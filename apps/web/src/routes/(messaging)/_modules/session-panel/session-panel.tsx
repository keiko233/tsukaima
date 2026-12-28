"use client";

import { useEffect, useState, type ReactNode } from "react";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@tsukaima/ui";
import { m } from "@/paraglide/messages";
import { BehaviourTab } from "./behaviour-tab";
import { OverviewTab } from "./overview-tab";
import { RelatedTab } from "./related-tab";

export { BehaviourTab } from "./behaviour-tab";
export { RelatedTab } from "./related-tab";
export { SessionActions } from "./session-actions";

export interface SessionPanelTabDef {
	readonly id: string;
	readonly label: ReactNode;
	readonly content: ReactNode;
}

function tabStorageKey(surface: "chat" | "workspace"): string {
	return `tsukaima.webui.inspector-tab.${surface}`;
}

function readInitialTab(
	surface: "chat" | "workspace",
	allowedIds: readonly string[],
	fallback: string,
): string {
	if (typeof window === "undefined") return fallback;
	try {
		const raw = window.localStorage.getItem(tabStorageKey(surface));
		if (raw && allowedIds.includes(raw)) return raw;
	} catch {
		// Ignore storage errors.
	}
	return fallback;
}

export function SessionPanel({
	sessionId,
	surface = "chat",
	tabs: extraTabs = [],
}: {
	readonly sessionId: string;
	readonly surface?: "chat" | "workspace";
	readonly tabs?: readonly SessionPanelTabDef[];
}) {
	const coreTabs: readonly SessionPanelTabDef[] = [
		{
			id: "overview",
			label: m.chats_panel_tab_overview(),
			content: <OverviewTab sessionId={sessionId} />,
		},
		{
			id: "behaviour",
			label: m.chats_panel_tab_behaviour(),
			content: <BehaviourTab sessionId={sessionId} surface={surface} />,
		},
		{
			id: "related",
			label: m.chats_panel_tab_related(),
			content: <RelatedTab sessionId={sessionId} />,
		},
	];
	const allTabs = [...extraTabs, ...coreTabs];
	const allowedIds = allTabs.map((tab) => tab.id);
	const defaultTab = allTabs[0]?.id ?? "overview";
	const [activeTab, setActiveTab] = useState<string>(() =>
		readInitialTab(surface, allowedIds, defaultTab),
	);

	useEffect(() => {
		if (!allowedIds.includes(activeTab)) {
			setActiveTab(defaultTab);
		}
	}, [activeTab, allowedIds, defaultTab]);

	const handleTabChange = (next: string) => {
		setActiveTab(next);
		if (typeof window !== "undefined") {
			try {
				window.localStorage.setItem(tabStorageKey(surface), next);
			} catch {
				// Ignore storage errors.
			}
		}
	};

	return (
		<Tabs
			value={activeTab}
			onValueChange={handleTabChange}
			className="flex h-full min-h-0 flex-col"
		>
			<TabsList aria-label={m.chats_panel_title()} className="shrink-0 px-3">
				{allTabs.map((tab) => (
					<TabsTrigger key={tab.id} value={tab.id}>
						{tab.label}
					</TabsTrigger>
				))}
			</TabsList>
			{allTabs.map((tab) => (
				<TabsContent
					key={tab.id}
					value={tab.id}
					keepMounted={tab.id === "behaviour"}
					className="mt-0 flex min-h-0 flex-1 flex-col overflow-y-auto [&[hidden]]:hidden"
				>
					{tab.content}
				</TabsContent>
			))}
		</Tabs>
	);
}
