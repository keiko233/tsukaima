import type { WorkspaceSummary } from "./api";
import { m } from "@/paraglide/messages";

export type WorkspaceStatus = WorkspaceSummary["taskStatus"];

export function workspaceStatusLabel(status: WorkspaceStatus): string {
	switch (status) {
		case "pending":
			return m.workspace_status_pending();
		case "in_progress":
			return m.workspace_status_in_progress();
		case "awaiting_approval":
			return m.workspace_status_awaiting_approval();
		case "approved":
			return m.workspace_status_approved();
		case "deploying":
			return m.workspace_status_deploying();
		case "completed":
			return m.workspace_status_completed();
		case "failed":
			return m.workspace_status_failed();
		case "cancelled":
			return m.workspace_status_cancelled();
		default:
			return m.workspace_status_draft();
	}
}

export function workspaceStatusClass(status: WorkspaceStatus): string {
	switch (status) {
		case "failed":
			return "text-destructive";
		case "awaiting_approval":
			return "text-warning";
		default:
			return "text-muted-foreground";
	}
}

export function isWorkspaceStatusActive(status: WorkspaceStatus): boolean {
	return status === "in_progress" || status === "deploying";
}
