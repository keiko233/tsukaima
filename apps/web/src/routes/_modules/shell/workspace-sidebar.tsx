"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate, useRouterState } from "@tanstack/react-router";
import { Box, Code2, Loader2, Plus, Wrench } from "lucide-react";
import { useState } from "react";
import { Button } from "@tsukaima/ui/components/motion/button";
import { cn } from "@tsukaima/ui/lib/utils";
import { orpc } from "@/lib/api";
import { errorMessage, useToast } from "@/lib/toast";
import {
	isWorkspaceStatusActive,
	workspaceStatusLabel,
} from "@/lib/workspace-status";
import { m } from "@/paraglide/messages";
import { formatTimestamp, previewText } from "../lib/format";
import { IconTile, InlineError, SidebarEmpty, SidebarSearch, rowClass } from "./primitives";

export function WorkspaceSidebar({ onNavigate }: { onNavigate: () => void }) {
	const toast = useToast();
	const queryClient = useQueryClient();
	const navigate = useNavigate();
	const pathname = useRouterState({ select: (state) => state.location.pathname });
	const activeSessionId = pathname.startsWith("/workspace/")
		? pathname.slice("/workspace/".length).split("/")[0]
		: null;
	const [search, setSearch] = useState("");
	const workspaces = useQuery(orpc.admin.workspace.list.queryOptions({ input: {} }));
	const createWorkspace = useMutation(
		orpc.admin.workspace.create.mutationOptions({
			onError: (error) =>
				toast.error(m.toast_workspace_create_failed(), { description: errorMessage(error) }),
			onSuccess: async ({ sessionId }) => {
				toast.success(m.toast_workspace_created());
				await queryClient.invalidateQueries({ queryKey: orpc.admin.workspace.key() });
				onNavigate();
				await navigate({ params: { sessionId }, to: "/workspace/$sessionId" });
			},
		}),
	);
	const query = search.trim().toLowerCase();
	const visible =
		workspaces.data?.filter(
			(workspace) =>
				query.length === 0 ||
				workspace.title.toLowerCase().includes(query) ||
				(workspace.goal?.toLowerCase().includes(query) ?? false) ||
				(workspace.taskId?.toLowerCase().includes(query) ?? false) ||
				workspace.tags.some((tag) => tag.toLowerCase().includes(query)),
		) ?? [];

	return (
		<div className="flex min-h-0 flex-1 flex-col">
			<div className="shrink-0 space-y-2 px-3 pt-3 pb-2">
				<div className="flex items-center justify-between gap-2">
					<h1 className="text-sm font-semibold">{m.tab_workspace()}</h1>
					<Button
						className="h-7 gap-1 rounded-lg px-2 text-xs"
						size="xs"
						variant="ghost"
						disabled={createWorkspace.isPending}
						onClick={() => createWorkspace.mutate({})}
					>
						<Plus className="size-3.5" />
						{m.workspace_new()}
					</Button>
				</div>
				<SidebarSearch label={m.search_workspaces()} value={search} onChange={setSearch} />
			</div>
			<div className="min-h-0 flex-1 overflow-y-auto px-2 pb-3">
				{workspaces.isPending ? (
					<div className="px-2 py-4 text-xs text-muted-foreground">{m.loading()}</div>
				) : workspaces.isError ? (
					<InlineError
						message={workspaces.error.message}
						onRetry={() => void workspaces.refetch()}
						retryLabel={m.retry()}
					/>
				) : visible.length === 0 ? (
					<SidebarEmpty
						action={
							<Button
								size="sm"
								variant="outline"
								disabled={createWorkspace.isPending}
								onClick={() => createWorkspace.mutate({})}
							>
								<Plus className="size-3.5" />
								{m.workspace_new()}
							</Button>
						}
						icon={Code2}
						title={query.length > 0 ? m.workspaces_no_results() : m.workspaces_empty_title()}
					/>
				) : (
					visible.map((workspace) => {
						const active = activeSessionId === workspace.id;
						return (
							<button
								key={workspace.id}
								type="button"
								aria-current={active ? "page" : undefined}
								onClick={() => {
									onNavigate();
									void navigate({
										params: { sessionId: workspace.id },
										to: "/workspace/$sessionId",
									});
								}}
								className={rowClass(active)}
							>
								<IconTile
									icon={
										workspace.workspaceKind === "sandbox"
											? Box
											: workspace.workspaceKind === "maintenance"
												? Wrench
												: Code2
									}
								/>
								<span className="min-w-0 flex-1">
									<span className="flex items-baseline justify-between gap-2">
										<span className="truncate text-[13px] font-medium">{workspace.title}</span>
										{isWorkspaceStatusActive(workspace.taskStatus) ? (
											<Loader2
												aria-label={workspaceStatusLabel(workspace.taskStatus)}
												className="size-3 shrink-0 animate-spin self-center text-muted-foreground"
											/>
										) : workspace.taskStatus === "failed" ||
										  workspace.taskStatus === "awaiting_approval" ? (
											<span
												className={cn(
													"shrink-0 text-xs",
													workspace.taskStatus === "failed" ? "text-destructive" : "text-warning",
												)}
											>
												{workspaceStatusLabel(workspace.taskStatus)}
											</span>
										) : (
											<span className="shrink-0 font-mono text-xs text-muted-foreground">
												{formatTimestamp(workspace.updatedAt)}
											</span>
										)}
									</span>
									<span className="block truncate text-xs text-muted-foreground">
										{previewText(workspace.latestMessage?.contentText, m.workspaces_empty_preview())}
									</span>
								</span>
							</button>
						);
					})
				)}
			</div>
		</div>
	);
}
