"use client";

import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Database, Loader2, MessageSquare, ListTodo, X } from "lucide-react";
import { useState } from "react";
import type { SessionDetail, WorkspaceDetail, WorkspaceTodo } from "@tsukaima/contracts";
import { Button } from "@tsukaima/ui/components/button";
import { IconButton } from "@tsukaima/ui/components/icon-button";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@tsukaima/ui/components/tabs";
import { RunLedger, type LedgerStep } from "@tsukaima/ui/components/run-ledger";
import type { StatusKey } from "@tsukaima/ui/components/status";
import { orpc } from "@/lib/api";
import { errorMessage, useToast } from "@/lib/toast";
import { workspaceStatusClass, workspaceStatusLabel } from "@/lib/workspace-status";
import { cn } from "@tsukaima/ui/lib/utils";
import { m } from "@/paraglide/messages";
import { ContextPanel } from "./context-panel";
import { SessionModelView } from "./session-model-view";
export type InspectorTab =
	| "context"
	| "commands"
	| "model"
	| "trigger"
	| "pacing"
	| "persona"
	| "schedules"
	| "todos"
	| "sessions"
	| "data"
	| "git";
import { SessionSchedulesView } from "./session-schedules-view";
import { WorkspaceGitPanel } from "./workspace-git-panel";

const WORKSPACE_TABS = [
	"context",
	"model",
	"todos",
	"sessions",
	"git",
	"data",
	"schedules",
] as const;
type WorkspaceTab = (typeof WORKSPACE_TABS)[number];

function workspaceTab(tab: InspectorTab): WorkspaceTab {
	return tab === "model" ||
		tab === "todos" ||
		tab === "sessions" ||
		tab === "data" ||
		tab === "git" ||
		tab === "schedules"
		? tab
		: "context";
}

function todoStatus(
	status: WorkspaceTodo["status"],
): "pending" | "in-progress" | "completed" | "cancelled" {
	return status === "in_progress" ? "in-progress" : status;
}

function TagsEditor({ sessionId, tags }: { sessionId: string; tags: string[] }) {
	const toast = useToast();
	const queryClient = useQueryClient();
	const [value, setValue] = useState(tags.join(", "));
	const update = useMutation(
		orpc.admin.workspace.update.mutationOptions({
			onError: (error) => toast.error(m.error_generic(), { description: errorMessage(error) }),
			onSuccess: async () => {
				await queryClient.invalidateQueries({ queryKey: orpc.admin.workspace.key() });
			},
		}),
	);
	return (
		<form
			className="flex items-center gap-1"
			onSubmit={(event) => {
				event.preventDefault();
				update.mutate({
					sessionId,
					tags: value
						.split(",")
						.map((tag) => tag.trim())
						.filter((tag) => tag.length > 0),
				});
			}}
		>
			<input
				value={value}
				onChange={(event) => setValue(event.target.value)}
				aria-label={m.workspace_tags()}
				className="min-w-0 flex-1 rounded-md border border-border bg-background px-2 py-1 text-xs outline-none focus-visible:ring-2 focus-visible:ring-ring"
			/>
			<Button type="submit" size="sm" variant="ghost" disabled={update.isPending}>
				{m.save()}
			</Button>
		</form>
	);
}

export function WorkspaceInspectorTabs({
	activeTab,
	isRunning,
	onClose,
	onTabChange,
	session,
	workspace,
}: {
	activeTab: InspectorTab;
	isRunning: boolean;
	onClose?: () => void;
	onTabChange: (tab: InspectorTab) => void;
	session: SessionDetail;
	workspace?: WorkspaceDetail | null;
}) {
	const selected = workspaceTab(activeTab);
	const workspaceKind = workspace?.workspace.workspaceKind;
	const isNonCoding = workspaceKind === "sandbox" || workspaceKind === "maintenance";
	const effectiveSelected =
		isNonCoding && (selected === "git" || selected === "data") ? "context" : selected;
	const ledgerSteps: LedgerStep[] = (workspace?.todos ?? []).map((todo) => {
		const mapped = todoStatus(todo.status);
		const state: StatusKey =
			mapped === "in-progress"
				? "run"
				: mapped === "completed"
					? "ok"
					: mapped === "cancelled"
						? "off"
						: "queue";
		return {
			id: todo.id,
			state,
			title: todo.content,
			...(todo.status === "in_progress" ? { detail: m.workspace_status_in_progress() } : {}),
		};
	});
	return (
		<div className="flex h-full min-h-0 flex-col">
			<div className="flex h-9 items-center justify-between gap-2 border-b border-border px-3">
				<h2 className="text-sm font-semibold text-ink">{m.inspector_title()}</h2>
				{onClose ? (
					<IconButton label={m.inspector_close()} type="button" size="sm" onClick={onClose} className="size-6 rounded-md text-muted-foreground hover:text-ink" icon={<X className="size-3" />} />
				) : null}
			</div>
			<Tabs
				value={effectiveSelected}
				onValueChange={(value) => {
					if (
						value === "context" ||
						value === "model" ||
						value === "todos" ||
						value === "sessions" ||
						value === "data" ||
						value === "git" ||
						value === "schedules"
					) {
						onTabChange(value);
					}
				}}
				className="flex min-h-0 flex-1 flex-col"
			>
				<div className="shrink-0 border-b border-border px-1.5">
					<TabsList className="w-full justify-between gap-0">
						<TabsTrigger
							value="context"
							className="min-h-0 flex-1 justify-center px-0.5 pt-1 pb-1.5 text-xs font-normal"
						>
							{m.workspace_inspector_context()}
						</TabsTrigger>
						<TabsTrigger
							value="model"
							className="min-h-0 flex-1 justify-center px-0.5 pt-1 pb-1.5 text-xs font-normal"
						>
							{m.inspector_tab_model()}
						</TabsTrigger>
						<TabsTrigger
							value="todos"
							className="min-h-0 flex-1 justify-center px-0.5 pt-1 pb-1.5 text-xs font-normal"
						>
							<span className="inline-flex items-center gap-1">
								{m.workspace_inspector_todos()}
								{isRunning ? <Loader2 aria-hidden="true" className="size-3 animate-spin" /> : null}
							</span>
						</TabsTrigger>
						<TabsTrigger
							value="sessions"
							className="min-h-0 flex-1 justify-center px-0.5 pt-1 pb-1.5 text-xs font-normal"
						>
							{m.workspace_inspector_sessions()}
						</TabsTrigger>
						{isNonCoding ? null : (
							<TabsTrigger
								value="git"
								className="min-h-0 flex-1 justify-center px-0.5 pt-1 pb-1.5 text-xs font-normal"
							>
								Git
							</TabsTrigger>
						)}
						{isNonCoding ? null : (
							<TabsTrigger
								value="data"
								className="min-h-0 flex-1 justify-center px-0.5 pt-1 pb-1.5 text-xs font-normal"
							>
								{m.workspace_inspector_data()}
							</TabsTrigger>
						)}
						<TabsTrigger
							value="schedules"
							className="min-h-0 flex-1 justify-center px-0.5 pt-1 pb-1.5 text-xs font-normal"
						>
							{m.tasks_inspector_tab()}
						</TabsTrigger>
					</TabsList>
				</div>
				<TabsContent value="context" className="mt-0 flex min-h-0 flex-1 flex-col">
					<div className="border-b border-border px-3 py-2">
						<div className="flex items-center justify-between gap-2">
							<span className="truncate text-sm font-medium text-ink">
								{workspace?.workspace.title ?? session.title}
							</span>
							{workspaceKind === "sandbox" ? (
								<span className="shrink-0 rounded-md border border-line2 px-1.5 py-0.5 text-xs text-muted-foreground">
									{m.workspace_sandbox_badge()}
								</span>
							) : workspaceKind === "maintenance" ? (
								<span className="shrink-0 rounded-md border border-line2 px-1.5 py-0.5 text-xs text-muted-foreground">
									{m.workspace_maintenance_badge()}
								</span>
							) : null}
							<span
								className={cn(
									"shrink-0 text-xs",
									workspaceStatusClass(workspace?.workspace.taskStatus ?? null),
								)}
							>
								{workspaceStatusLabel(workspace?.workspace.taskStatus ?? null)}
							</span>
						</div>
						<div className="mt-1 line-clamp-2 text-xs text-muted-foreground">
							{workspace?.workspace.goal ?? m.workspace_goal_missing()}
						</div>
						<div className="mt-1.5">
							<TagsEditor sessionId={session.id} tags={workspace?.workspace.tags ?? []} />
						</div>
					</div>
					<ContextPanel embedded enabled={selected === "context"} sessionId={session.id} />
				</TabsContent>
				<TabsContent value="model" className="mt-0 flex min-h-0 flex-1 flex-col">
					<SessionModelView sessionId={session.id} surface="workspace" />
				</TabsContent>
				<TabsContent value="git" className="mt-0 flex min-h-0 flex-1 flex-col">
					{effectiveSelected === "git" && !isNonCoding ? (
						<WorkspaceGitPanel key={session.id} sessionId={session.id} />
					) : null}
				</TabsContent>
				<TabsContent value="todos" className="mt-0 min-h-0 flex-1 overflow-y-auto p-3">
					{ledgerSteps.length === 0 ? (
						<p className="text-xs text-muted-foreground">{m.workspace_todo_empty()}</p>
					) : (
						<RunLedger label={m.workspace_todo_empty()} steps={ledgerSteps} density="standard" />
					)}
				</TabsContent>
				<TabsContent value="sessions" className="mt-0 min-h-0 flex-1 overflow-y-auto p-3">
					{(workspace?.references ?? []).length === 0 ? (
						<p className="text-xs text-muted-foreground">{m.workspace_references_empty()}</p>
					) : (
						<div className="space-y-1.5">
							{(workspace?.references ?? []).map((reference) => (
								<div
									key={reference.id}
									className="rounded-md border border-border bg-card px-2 py-1.5"
								>
									<div className="flex items-center gap-1.5">
										<MessageSquare className="size-3 text-muted-foreground" />
										<span className="min-w-0 flex-1 truncate text-xs text-ink">
											{reference.title}
										</span>
										<span className="shrink-0 text-xs text-muted-foreground">
											{reference.kind}
										</span>
									</div>
									<div className="mt-1 font-mono text-xs text-muted-foreground">
										{reference.sessionId}
									</div>
								</div>
							))}
						</div>
					)}
				</TabsContent>
				<TabsContent value="data" className="mt-0 min-h-0 flex-1 overflow-y-auto p-3">
					<div className="flex items-center gap-1.5 text-xs font-medium text-ink">
						<Database className="size-3.5 text-muted-foreground" />
						{m.workspace_sql_readonly()}
					</div>
					<p className="mt-1.5 text-xs leading-4 text-muted-foreground">
						{m.workspace_sql_empty()}
					</p>
					<div className="mt-3 flex items-center gap-1.5 text-xs font-medium text-ink">
						<ListTodo className="size-3.5 text-muted-foreground" />
						{m.workspace_sql_tables()}
					</div>
					<div className="mt-1.5 space-y-1 font-mono text-xs text-muted-foreground">
						{[
							"coding_tasks",
							"coding_proposals",
							"coding_approvals",
							"coding_deployments",
							"workspace_sessions",
							"workspace_todos",
							"workspace_references",
							"conversations",
						].map((table) => (
							<div key={table}>{table}</div>
						))}
					</div>
				</TabsContent>
				<TabsContent value="schedules" className="mt-0 flex min-h-0 flex-1 flex-col">
					<SessionSchedulesView sessionId={session.id} />
				</TabsContent>
			</Tabs>
		</div>
	);
}
