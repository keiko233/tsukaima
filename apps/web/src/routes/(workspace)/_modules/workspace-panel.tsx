"use client";

import type { WorkspaceDetail } from "@tsukaima/contracts";
import { useEffect, useState } from "react";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@tsukaima/ui";
import { m } from "@/paraglide/messages";
import { BehaviourTab } from "../../(messaging)/_modules/session-panel/session-panel";
import { WorkspaceProgressTab } from "./workspace-progress-tab";
import { WorkspaceRelatedTab } from "./workspace-related-tab";

const PANEL_TAB_KEY = "tsukaima.webui.inspector-tab.workspace";
const TAB_IDS = ["progress", "behaviour", "related"] as const;
type WorkspacePanelTabId = (typeof TAB_IDS)[number];

function readInitialTab(): WorkspacePanelTabId {
	if (typeof window === "undefined") return "progress";
	try {
		const raw = window.localStorage.getItem(PANEL_TAB_KEY);
		if (raw === "progress" || raw === "behaviour" || raw === "related") return raw;
	} catch {
		// Ignore storage errors.
	}
	return "progress";
}

export function WorkspacePanel({
	sessionId,
	workspaceDetail,
	workspacePending,
	workspaceError,
	onRetryWorkspace,
}: {
	readonly sessionId: string;
	readonly workspaceDetail: WorkspaceDetail | null | undefined;
	readonly workspacePending: boolean;
	readonly workspaceError?: string | null;
	readonly onRetryWorkspace?: () => void;
}) {
	const [activeTab, setActiveTab] = useState<WorkspacePanelTabId>(readInitialTab);

	useEffect(() => {
		try {
			window.localStorage.setItem(PANEL_TAB_KEY, activeTab);
		} catch {
			// Ignore storage errors.
		}
	}, [activeTab]);

	return (
		<Tabs
			value={activeTab}
			onValueChange={(next) => {
				if (next === "progress" || next === "behaviour" || next === "related") {
					setActiveTab(next);
				}
			}}
			className="flex h-full min-h-0 flex-col"
		>
			<TabsList aria-label={m.workspace_panel_title()} className="shrink-0 px-3">
				<TabsTrigger value="progress">{m.workspace_panel_tab_progress()}</TabsTrigger>
				<TabsTrigger value="behaviour">{m.workspace_panel_tab_behaviour()}</TabsTrigger>
				<TabsTrigger value="related">{m.workspace_panel_tab_related()}</TabsTrigger>
			</TabsList>
			<TabsContent
				value="progress"
				keepMounted={false}
				className="mt-0 flex min-h-0 flex-1 flex-col overflow-y-auto"
			>
				<WorkspaceProgressTab
					sessionId={sessionId}
					workspaceDetail={workspaceDetail}
					workspacePending={workspacePending}
					workspaceError={workspaceError ?? null}
					{...(onRetryWorkspace ? { onRetryWorkspace } : {})}
				/>
			</TabsContent>
			<TabsContent
				value="behaviour"
				keepMounted={false}
				className="mt-0 flex min-h-0 flex-1 flex-col overflow-y-auto"
			>
				<BehaviourTab sessionId={sessionId} surface="workspace" />
			</TabsContent>
			<TabsContent
				value="related"
				keepMounted={false}
				className="mt-0 flex min-h-0 flex-1 flex-col overflow-y-auto"
			>
				<WorkspaceRelatedTab sessionId={sessionId} workspaceDetail={workspaceDetail} />
			</TabsContent>
		</Tabs>
	);
}
