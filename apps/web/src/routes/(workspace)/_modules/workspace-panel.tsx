"use client";

import type { WorkspaceDetail, WorkspaceProposalSummary } from "@tsukaima/contracts";
import { useEffect, useState } from "react";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@tsukaima/ui";
import { m } from "@/paraglide/messages";
import { BehaviourTab } from "../../(messaging)/_modules/session-panel/session-panel";
import { WorkspaceChangesTab } from "./workspace-changes-tab";
import { isNonCodingWorkspace } from "./workspace-header";
import { WorkspaceProgressTab } from "./workspace-progress-tab";
import { WorkspaceRelatedTab } from "./workspace-related-tab";

const PANEL_TAB_KEY = "tsukaima.webui.inspector-tab.workspace";
type WorkspacePanelTabId = "progress" | "changes" | "behaviour" | "related";

function readInitialTab(): WorkspacePanelTabId {
	if (typeof window === "undefined") return "progress";
	try {
		const raw = window.localStorage.getItem(PANEL_TAB_KEY);
		if (raw === "progress" || raw === "changes" || raw === "behaviour" || raw === "related") {
			return raw;
		}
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
	changedFileCount,
	isRunning = false,
	onOpenFile,
	onRetryWorkspace,
	onApproveMergeProposal,
	onRejectProposal,
}: {
	readonly sessionId: string;
	readonly workspaceDetail: WorkspaceDetail | null | undefined;
	readonly workspacePending: boolean;
	readonly workspaceError?: string | null;
	readonly changedFileCount?: number | undefined;
	readonly isRunning?: boolean;
	readonly onOpenFile: (path?: string) => void;
	readonly onRetryWorkspace?: () => void;
	readonly onApproveMergeProposal?: (proposal: WorkspaceProposalSummary) => void;
	readonly onRejectProposal?: (proposal: WorkspaceProposalSummary) => void;
}) {
	const nonCoding = isNonCodingWorkspace(workspaceDetail?.workspace);
	const [activeTab, setActiveTab] = useState<WorkspacePanelTabId>(readInitialTab);
	const effectiveTab: WorkspacePanelTabId =
		nonCoding && activeTab === "changes" ? "progress" : activeTab;

	useEffect(() => {
		try {
			window.localStorage.setItem(PANEL_TAB_KEY, effectiveTab);
		} catch {
			// Ignore storage errors.
		}
	}, [effectiveTab]);

	return (
		<Tabs
			value={effectiveTab}
			onValueChange={(next) => {
				if (
					next === "progress" ||
					next === "changes" ||
					next === "behaviour" ||
					next === "related"
				) {
					setActiveTab(next);
				}
			}}
			className="flex h-full min-h-0 flex-col"
		>
			<TabsList aria-label={m.workspace_panel_title()} className="shrink-0 px-3">
				<TabsTrigger value="progress">{m.workspace_panel_tab_progress()}</TabsTrigger>
				{nonCoding ? null : (
					<TabsTrigger
						value="changes"
						{...(changedFileCount !== undefined && changedFileCount > 0
							? { count: changedFileCount }
							: {})}
					>
						{m.workspace_panel_tab_changes()}
					</TabsTrigger>
				)}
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
					onOpenFile={onOpenFile}
					{...(onRetryWorkspace ? { onRetryWorkspace } : {})}
				/>
			</TabsContent>
			{nonCoding ? null : (
				<TabsContent
					value="changes"
					keepMounted={false}
					className="mt-0 flex min-h-0 flex-1 flex-col overflow-y-auto"
				>
					<WorkspaceChangesTab sessionId={sessionId} onOpenFile={(path) => onOpenFile(path)} />
				</TabsContent>
			)}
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
				<WorkspaceRelatedTab
					sessionId={sessionId}
					workspaceDetail={workspaceDetail}
					isRunning={isRunning}
					onApproveMergeProposal={onApproveMergeProposal}
					onRejectProposal={onRejectProposal}
				/>
			</TabsContent>
		</Tabs>
	);
}
