"use client";

import { useQuery } from "@tanstack/react-query";
import type { WorkspaceDetail, WorkspaceTodo } from "@tsukaima/contracts";
import {
	Disclosure,
	DisclosurePanel,
	DisclosureTrigger,
	ErrorState,
	KeyValue,
	SectionLabel,
	Skeleton,
	StatusIcon,
	TextLink,
	type KeyValueItem,
	type StatusKey,
} from "@tsukaima/ui";
import { orpc } from "@/lib/api";
import { m } from "@/paraglide/messages";
import { ContextPanel } from "../../(messaging)/_modules/context-panel";
import { SessionActions } from "../../(messaging)/_modules/session-panel/session-panel";
import { formatTimestamp } from "../../_modules/lib/format";
import { isNonCodingWorkspace } from "./workspace-header";

export function todoStatusKey(status: WorkspaceTodo["status"]): StatusKey {
	switch (status) {
		case "in_progress":
			return "run";
		case "completed":
			return "ok";
		case "cancelled":
			return "off";
		default:
			return "queue";
	}
}

export function gitStatusWord(status: string): {
	readonly label: string;
	readonly className: string;
} {
	const code = status.trim();
	if (code.startsWith("D"))
		return { label: m.workspace_file_deleted(), className: "text-destructive" };
	if (code.startsWith("A")) return { label: m.workspace_file_added(), className: "text-success" };
	if (code === "??")
		return { label: m.workspace_file_untracked(), className: "text-muted-foreground" };
	if (code.startsWith("R")) return { label: m.workspace_file_renamed(), className: "text-warning" };
	return { label: m.workspace_file_modified(), className: "text-warning" };
}

export function WorkspaceTodosList({ todos }: { readonly todos: readonly WorkspaceTodo[] }) {
	const done = todos.filter((todo) => todo.status === "completed").length;
	return (
		<section className="space-y-2">
			<SectionLabel
				count={
					todos.length > 0 ? m.workspace_todos_count({ done, total: todos.length }) : undefined
				}
				className="px-0 pt-0"
			>
				{m.workspace_todos_title()}
			</SectionLabel>
			{todos.length === 0 ? (
				<p className="text-xs text-muted-foreground">{m.workspace_todo_empty()}</p>
			) : (
				<ul className="space-y-2">
					{todos.map((todo) => (
						<li key={todo.id} className="flex items-start gap-2 text-sm text-ink">
							<StatusIcon
								state={todoStatusKey(todo.status)}
								size={16}
								className="mt-0.5 shrink-0"
							/>
							<span
								className={
									todo.status === "completed"
										? "min-w-0 flex-1 wrap-anywhere text-ink-soft"
										: "min-w-0 flex-1 wrap-anywhere text-ink"
								}
							>
								{todo.content}
							</span>
						</li>
					))}
				</ul>
			)}
		</section>
	);
}

export function WorkspaceProgressTab({
	sessionId,
	workspaceDetail,
	workspaceError,
	onRetryWorkspace,
	onOpenFile,
	workspacePending,
}: {
	readonly sessionId: string;
	readonly workspaceDetail: WorkspaceDetail | null | undefined;
	readonly workspaceError?: string | null;
	readonly onRetryWorkspace?: () => void;
	readonly onOpenFile?: (path?: string) => void;
	readonly workspacePending: boolean;
}) {
	const nonCoding = isNonCodingWorkspace(workspaceDetail?.workspace);
	const policy = useQuery(
		orpc.admin.policies.get.queryOptions({ input: { conversationId: sessionId } }),
	);
	const stats = useQuery(orpc.admin.sessions.contextStats.queryOptions({ input: { sessionId } }));
	const git = useQuery({
		...orpc.admin.workspace.git.queryOptions({ input: { sessionId } }),
		enabled: workspaceDetail !== undefined && !nonCoding,
		refetchInterval: nonCoding ? false : 5_000,
	});

	if (workspacePending) {
		return (
			<div className="p-4">
				<Skeleton variant="rows" count={4} />
			</div>
		);
	}
	if (workspaceError) {
		return (
			<div className="p-4">
				<ErrorState
					variant="row"
					title={m.workspace_detail_load_failed()}
					description={workspaceError}
					{...(onRetryWorkspace ? { onRetry: onRetryWorkspace } : {})}
				/>
			</div>
		);
	}

	const todos = workspaceDetail?.todos ?? [];
	const files = git.data?.files ?? [];
	const model = policy.data?.policy.model ?? stats.data?.model;
	const thinking = policy.data?.policy.thinking;
	const modelText = model
		? `${model.modelId}${thinking ? ` · ${thinking}` : ""}`
		: m.chats_behaviour_following_default();
	const percent =
		stats.data && stats.data.contextWindow > 0
			? Math.min(100, Math.round(stats.data.usedPercent))
			: null;
	const createdAt = workspaceDetail?.workspace.createdAt ?? workspaceDetail?.session.createdAt;

	const facts: KeyValueItem[] = [
		{ id: "model", label: m.chats_fact_model(), value: modelText },
		{
			id: "context",
			label: m.workspace_context_label(),
			value:
				percent !== null ? (
					<span className="tabular-nums">{m.workspace_context_percent({ percent })}</span>
				) : (
					"—"
				),
		},
		...(createdAt
			? [
					{
						id: "started",
						label: m.workspace_started_at(),
						value: <span className="tabular-nums">{formatTimestamp(createdAt)}</span>,
					},
				]
			: []),
	];

	return (
		<div className="space-y-4 p-4">
			<WorkspaceTodosList todos={todos} />

			{!nonCoding ? (
				<section className="space-y-2 border-t border-border pt-3">
					<SectionLabel count={files.length > 0 ? files.length : undefined} className="px-0 pt-0">
						{m.workspace_panel_tab_changes()}
					</SectionLabel>
					{git.isPending ? (
						<Skeleton variant="text" count={3} />
					) : git.isError ? (
						<ErrorState
							variant="row"
							title={m.workspace_git_load_failed()}
							description={git.error.message}
							onRetry={() => void git.refetch()}
						/>
					) : git.data === null ? (
						<p className="text-xs text-muted-foreground">{m.workspace_git_unavailable()}</p>
					) : files.length === 0 ? (
						<p className="text-xs text-muted-foreground">{m.workspace_git_clean()}</p>
					) : (
						<div className="space-y-1.5">
							<ul className="space-y-0.5">
								{files.slice(0, 8).map((file) => {
									const badge = gitStatusWord(file.status);
									return (
										<li key={file.path}>
											<a
												href={`?view=changes&file=${encodeURIComponent(file.path)}`}
												onClick={(event) => {
													if (!onOpenFile) return;
													event.preventDefault();
													onOpenFile(file.path);
												}}
												className="flex items-center justify-between gap-2 rounded-md px-1.5 py-1 text-xs hover:bg-hover"
											>
												<span
													title={file.path}
													className="min-w-0 flex-1 truncate font-mono text-ink-soft"
												>
													{file.path}
												</span>
												{file.additions !== undefined && file.deletions !== undefined ? (
													<span className="flex shrink-0 items-center gap-1 font-mono tabular-nums">
														<span className="text-success">+{file.additions}</span>
														<span className="text-destructive">−{file.deletions}</span>
													</span>
												) : null}
												<span className={`shrink-0 ${badge.className}`}>{badge.label}</span>
											</a>
										</li>
									);
								})}
							</ul>
							{files.length > 8 && onOpenFile ? (
								<TextLink onClick={() => onOpenFile()}>
									{m.workspace_changes_more({ count: files.length })}
								</TextLink>
							) : null}
						</div>
					)}
				</section>
			) : null}

			<div className="border-t border-border pt-2">
				<KeyValue items={facts} />
				<div className="mt-2">
					<Disclosure>
						<DisclosureTrigger className="h-auto p-0 text-xs font-medium text-accent-ink hover:underline">
							{m.chats_context_details()}
						</DisclosureTrigger>
						<DisclosurePanel className="-mx-4 mt-2 border-t border-border">
							<ContextPanel embedded enabled sessionId={sessionId} />
						</DisclosurePanel>
					</Disclosure>
				</div>
			</div>

			<SessionActions sessionId={sessionId} />
		</div>
	);
}
