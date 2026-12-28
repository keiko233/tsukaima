"use client";

import { useQuery } from "@tanstack/react-query";
import { FileCode2, MessageSquare } from "lucide-react";
import { ErrorState, Skeleton } from "@tsukaima/ui";
import { cn } from "@tsukaima/ui/lib/utils";
import { orpc } from "@/lib/api";
import { splitFilePath } from "@/lib/workspace-diff";
import { m } from "@/paraglide/messages";
import { gitStatusWord } from "./workspace-progress-tab";

export function WorkspaceChangesTab({
	sessionId,
	commentCounts,
	readFiles,
	onOpenFile,
}: {
	readonly sessionId: string;
	readonly commentCounts?: ReadonlyMap<string, number>;
	readonly readFiles?: ReadonlySet<string>;
	readonly onOpenFile: (path: string) => void;
}) {
	const git = useQuery({
		...orpc.admin.workspace.git.queryOptions({ input: { sessionId } }),
		refetchInterval: 5_000,
	});

	if (git.isPending) {
		return (
			<div className="p-4">
				<Skeleton variant="rows" count={4} />
			</div>
		);
	}
	if (git.isError) {
		return (
			<div className="p-4">
				<ErrorState
					variant="row"
					title={m.workspace_git_load_failed()}
					description={git.error.message}
					onRetry={() => void git.refetch()}
				/>
			</div>
		);
	}
	if (git.data === null) {
		return <p className="p-4 text-xs text-muted-foreground">{m.workspace_git_unavailable()}</p>;
	}
	if (git.data.files.length === 0) {
		return <p className="p-4 text-xs text-muted-foreground">{m.workspace_git_clean()}</p>;
	}

	return (
		<div className="p-2">
			{git.data.truncated ? (
				<p className="px-2 pb-2 text-xs text-warning">{m.workspace_git_truncated()}</p>
			) : null}
			<ul className="space-y-0.5">
				{git.data.files.map((file) => {
					const { dir, name } = splitFilePath(file.path);
					const badge = gitStatusWord(file.status);
					const comments = commentCounts?.get(file.path) ?? 0;
					const isRead = readFiles?.has(file.path) ?? false;
					return (
						<li key={file.path}>
							<a
								href={`?view=changes&file=${encodeURIComponent(file.path)}`}
								onClick={(event) => {
									event.preventDefault();
									onOpenFile(file.path);
								}}
								className={cn(
									"flex items-center gap-2.5 rounded-lg px-2.5 py-2 text-start transition-colors hover:bg-hover",
									isRead && "opacity-60",
								)}
							>
								<FileCode2 aria-hidden="true" className="size-4 shrink-0 text-muted-foreground" />
								<div className="min-w-0 flex-1">
									<div className="truncate font-mono text-sm font-medium text-ink">{name}</div>
									{dir ? (
										<div className="truncate font-mono text-xs text-muted-foreground">{dir}</div>
									) : null}
								</div>
								{comments > 0 ? (
									<span className="inline-flex shrink-0 items-center gap-0.5 text-xs text-accent-ink tabular-nums">
										<MessageSquare aria-hidden="true" className="size-3" />
										{comments}
									</span>
								) : null}
								{file.additions !== undefined && file.deletions !== undefined ? (
									<span className="flex shrink-0 items-center gap-1 font-mono text-xs tabular-nums">
										<span className="text-success">+{file.additions}</span>
										<span className="text-destructive">−{file.deletions}</span>
									</span>
								) : null}
								<span className={cn("shrink-0 text-xs", badge.className)}>{badge.label}</span>
							</a>
						</li>
					);
				})}
			</ul>
		</div>
	);
}
