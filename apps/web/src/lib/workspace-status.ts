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
		case "completed":
			return "bg-emerald-500/10 text-emerald-600 dark:text-emerald-400";
		case "failed":
		case "cancelled":
			return "bg-destructive/10 text-destructive";
		case "in_progress":
		case "deploying":
			return "bg-amber-500/10 text-amber-600 dark:text-amber-400";
		case "awaiting_approval":
		case "approved":
			return "bg-sky-500/10 text-sky-600 dark:text-sky-400";
		default:
			return "bg-muted text-muted-foreground";
	}
}

export function isWorkspaceStatusActive(status: WorkspaceStatus): boolean {
	return status === "in_progress" || status === "deploying";
}
