"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link, useNavigate, useRouterState } from "@tanstack/react-router";
import { Code2, Plus, RotateCcw, Search } from "lucide-react";
import { useState } from "react";
import type { WorkspaceSummary } from "@tsukaima/contracts";
import {
	Button,
	Disclosure,
	DisclosurePanel,
	DisclosureTrigger,
	EmptyState,
	ErrorState,
	IconButton,
	Input,
	ListRow,
	SectionLabel,
	SidebarHeader,
	Skeleton,
	StatusIcon,
	Tag,
} from "@tsukaima/ui";
import { orpc } from "@/lib/api";
import { statusFromWorkspaceTask } from "@/lib/status";
import { errorMessage, useToast } from "@/lib/toast";
import { useConnection } from "@/lib/use-event-stream";
import { m } from "@/paraglide/messages";
import { formatTimestamp, previewText } from "../lib/format";
import { useShellActions } from "./shell-navigation";

function isFinishedWorkspace(workspace: WorkspaceSummary): boolean {
	return (
		workspace.taskStatus === "completed" ||
		workspace.taskStatus === "failed" ||
		workspace.taskStatus === "cancelled"
	);
}

function matchesSearch(workspace: WorkspaceSummary, query: string): boolean {
	if (query.length === 0) return true;
	return (
		workspace.title.toLowerCase().includes(query) ||
		(workspace.goal?.toLowerCase().includes(query) ?? false) ||
		(workspace.taskId?.toLowerCase().includes(query) ?? false) ||
		workspace.tags.some((tag) => tag.toLowerCase().includes(query))
	);
}

function WorkspaceRow({
	workspace,
	active,
	onSelect,
	actions,
}: {
	readonly workspace: WorkspaceSummary;
	readonly active: boolean;
	readonly onSelect: () => void;
	readonly actions?: React.ReactNode;
}) {
	const statusSpec = workspace.taskStatus ? statusFromWorkspaceTask(workspace.taskStatus) : null;
	const description =
		workspace.taskStatus === "awaiting_approval"
			? m.workspace_waiting_for_you()
			: previewText(workspace.latestMessage?.contentText, m.workspaces_empty_preview());
	const kindTag =
		workspace.workspaceKind === "sandbox"
			? m.workspace_sandbox_badge()
			: workspace.workspaceKind === "maintenance"
				? m.workspace_maintenance_badge()
				: null;

	return (
		<ListRow
			selected={active}
			{...(statusSpec
				? {
						leading: (
							<span className="grid size-8 shrink-0 place-items-center">
								<StatusIcon state={statusSpec.state} size={16} {...(statusSpec.label ? { label: statusSpec.label } : {})} />
							</span>
						),
					}
				: {})}
			title={
				<span className="flex min-w-0 items-center gap-1.5">
					<span className="min-w-0 flex-1 truncate">{workspace.title}</span>
					{kindTag ? <Tag>{kindTag}</Tag> : null}
				</span>
			}
			description={description}
			meta={formatTimestamp(workspace.updatedAt)}
			actions={actions}
			render={
				<Link
					params={{ sessionId: workspace.id }}
					to="/workspace/$sessionId"
					onClick={onSelect}
				/>
			}
		/>
	);
}

export function WorkspaceSidebar({ onNavigate }: { onNavigate: () => void }) {
	const toast = useToast();
	const { openPalette } = useShellActions();
	const { disconnected } = useConnection();
	const queryClient = useQueryClient();
	const navigate = useNavigate();
	const pathname = useRouterState({ select: (state) => state.location.pathname });
	const activeSessionId = pathname.startsWith("/workspace/")
		? decodeURIComponent(pathname.slice("/workspace/".length).split("/")[0] ?? "")
		: null;
	const [search, setSearch] = useState("");
	const [archivedOpen, setArchivedOpen] = useState(false);

	const workspaces = useQuery(orpc.admin.workspace.list.queryOptions({ input: {} }));
	const allWorkspaces = useQuery({
		...orpc.admin.workspace.list.queryOptions({ input: { includeArchived: true } }),
		enabled: archivedOpen,
	});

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

	const restoreSession = useMutation(
		orpc.admin.sessions.update.mutationOptions({
			onError: (error) =>
				toast.error(m.toast_session_update_failed(), { description: errorMessage(error) }),
		}),
	);

	const handleRestore = (workspace: WorkspaceSummary) => {
		restoreSession.mutate(
			{ sessionId: workspace.id, status: "active" },
			{
				onSuccess: async () => {
					await Promise.all([
						queryClient.invalidateQueries({ queryKey: orpc.admin.workspace.key() }),
						queryClient.invalidateQueries({ queryKey: orpc.admin.chats.key() }),
						queryClient.invalidateQueries({ queryKey: orpc.admin.sessions.key() }),
					]);
					toast.success(m.toast_session_restored(), {
						undo: async () => {
							await restoreSession.mutateAsync({ sessionId: workspace.id, status: "archived" });
							await Promise.all([
								queryClient.invalidateQueries({ queryKey: orpc.admin.workspace.key() }),
								queryClient.invalidateQueries({ queryKey: orpc.admin.chats.key() }),
								queryClient.invalidateQueries({ queryKey: orpc.admin.sessions.key() }),
							]);
						},
					});
				},
			},
		);
	};

	const openWorkspace = (sessionId: string) => {
		onNavigate();
		void navigate({ params: { sessionId }, to: "/workspace/$sessionId" });
	};

	const query = search.trim().toLowerCase();
	const items = workspaces.data ?? [];
	const visible = items.filter((workspace) => matchesSearch(workspace, query));
	const activeGroup = visible.filter((workspace) => !isFinishedWorkspace(workspace));
	const finishedGroup = visible.filter((workspace) => isFinishedWorkspace(workspace));

	const activeIds = new Set(items.map((item) => item.id));
	const archivedItems = (allWorkspaces.data ?? []).filter(
		(workspace) => !activeIds.has(workspace.id) && matchesSearch(workspace, query),
	);

	return (
		<div className="flex min-h-0 flex-1 flex-col">
			<SidebarHeader
				title={m.tab_workspace()}
				actions={
					<>
						<IconButton
							className="md:hidden"
							label={m.shell_search()}
							onClick={openPalette}
							size="sm"
							icon={<Search aria-hidden="true" />}
						/>
						<IconButton
							label={m.workspace_new()}
							size="sm"
							loading={createWorkspace.isPending}
							disabled={disconnected || createWorkspace.isPending}
							onClick={() => createWorkspace.mutate({})}
							icon={<Plus aria-hidden="true" />}
						/>
					</>
				}
			>
				<Input
					type="search"
					aria-label={m.search_workspaces()}
					placeholder={m.search_workspaces()}
					value={search}
					onValueChange={setSearch}
					leadingIcon={<Search aria-hidden="true" />}
				/>
			</SidebarHeader>

			<div className="min-h-0 flex-1 overflow-y-auto px-2 pb-3">
				{workspaces.isPending ? (
					<div className="px-2 py-2">
						<Skeleton variant="rows" count={5} />
					</div>
				) : workspaces.isError ? (
					<ErrorState
						variant="row"
						title={workspaces.error.message}
						onRetry={() => void workspaces.refetch()}
					/>
				) : visible.length === 0 ? (
					<EmptyState
						icon={<Code2 aria-hidden="true" />}
						title={query.length > 0 ? m.workspaces_no_results() : m.workspaces_empty_title()}
						{...(query.length === 0 ? { description: m.workspaces_empty() } : {})}
						action={
							query.length > 0 ? (
								<Button size="sm" variant="secondary" onClick={() => setSearch("")}>
									{m.workspace_clear_search()}
								</Button>
							) : (
								<Button
									size="sm"
									variant="secondary"
									disabled={disconnected || createWorkspace.isPending}
									leadingIcon={<Plus aria-hidden="true" />}
									onClick={() => createWorkspace.mutate({})}
								>
									{m.workspace_new()}
								</Button>
							)
						}
					/>
				) : (
					<>
						{activeGroup.length > 0 ? (
							<section aria-label={m.workspace_group_active()}>
								<SectionLabel count={activeGroup.length}>
									{m.workspace_group_active()}
								</SectionLabel>
								<ul className="flex flex-col gap-0.5">
									{activeGroup.map((workspace) => (
										<WorkspaceRow
											key={workspace.id}
											workspace={workspace}
											active={activeSessionId === workspace.id}
											onSelect={() => openWorkspace(workspace.id)}
										/>
									))}
								</ul>
							</section>
						) : null}

						{finishedGroup.length > 0 ? (
							<section aria-label={m.workspace_group_finished()}>
								<SectionLabel count={finishedGroup.length}>
									{m.workspace_group_finished()}
								</SectionLabel>
								<ul className="flex flex-col gap-0.5">
									{finishedGroup.map((workspace) => (
										<WorkspaceRow
											key={workspace.id}
											workspace={workspace}
											active={activeSessionId === workspace.id}
											onSelect={() => openWorkspace(workspace.id)}
										/>
									))}
								</ul>
							</section>
						) : null}
					</>
				)}

				<div className="mt-3 border-t border-border pt-2">
					<Disclosure open={archivedOpen} onOpenChange={setArchivedOpen}>
						<DisclosureTrigger className="flex w-full items-center gap-2 rounded-lg px-3 py-1.5 text-start text-xs font-medium text-muted-foreground hover:bg-hover hover:text-ink">
							{m.workspace_show_archived()}
						</DisclosureTrigger>
						<DisclosurePanel className="pt-1">
							{allWorkspaces.isPending ? (
								<div className="px-2 py-2">
									<Skeleton variant="rows" count={2} />
								</div>
							) : allWorkspaces.isError ? (
								<ErrorState
									variant="row"
									title={allWorkspaces.error.message}
									onRetry={() => void allWorkspaces.refetch()}
								/>
							) : archivedItems.length === 0 ? (
								<p className="px-3 py-2 text-xs text-muted-foreground">
									{m.workspace_archived_empty()}
								</p>
							) : (
								<ul className="flex flex-col gap-0.5">
									{archivedItems.map((workspace) => (
										<WorkspaceRow
											key={workspace.id}
											workspace={workspace}
											active={activeSessionId === workspace.id}
											onSelect={() => openWorkspace(workspace.id)}
											actions={
												<IconButton
													size="sm"
													label={m.workspace_restore_action()}
													disabled={disconnected || restoreSession.isPending}
													icon={<RotateCcw aria-hidden="true" />}
													onClick={() => handleRestore(workspace)}
												/>
											}
										/>
									))}
								</ul>
							)}
						</DisclosurePanel>
					</Disclosure>
				</div>
			</div>
		</div>
	);
}
