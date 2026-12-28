"use client";

import { FileCode2, MessageSquare } from "lucide-react";
import { ErrorState, Skeleton } from "@tsukaima/ui";
import { cn } from "@tsukaima/ui/lib/utils";
import { splitFilePath } from "@/lib/workspace-diff";
import { m } from "@/paraglide/messages";
import { gitStatusWord } from "./workspace-progress-tab";

export function WorkspaceChangesFileList({
	files,
	activePath,
	compact,
	wide,
	isPending,
	isError,
	errorMessage,
	unavailable,
	commentCounts,
	readChecksums,
	activeChecksum,
	onRetry,
	onSelectFile,
}: {
	readonly files: readonly {
		readonly additions?: number | undefined;
		readonly deletions?: number | undefined;
		readonly path: string;
		readonly status: string;
	}[];
	readonly activePath: string | undefined;
	readonly compact: boolean;
	readonly wide: boolean;
	readonly isPending: boolean;
	readonly isError: boolean;
	readonly errorMessage: string | undefined;
	readonly unavailable: boolean;
	readonly commentCounts: ReadonlyMap<string, number>;
	readonly readChecksums: Readonly<Record<string, string>>;
	readonly activeChecksum: string;
	readonly onRetry: () => void;
	readonly onSelectFile: (path: string) => void;
}) {
	return (
		<aside
			aria-label={m.workspace_panel_tab_changes()}
			className={cn(
				"flex min-h-0 shrink-0 flex-col border-r border-border bg-sidebar",
				compact ? "w-full" : wide ? "w-column" : "w-60",
			)}
		>
			<div className="flex h-12 shrink-0 items-center justify-between gap-2 border-b border-border px-3">
				<span className="text-sm font-semibold text-ink">{m.workspace_panel_tab_changes()}</span>
				<span className="text-xs text-muted-foreground tabular-nums">{files.length}</span>
			</div>
			<div className="min-h-0 flex-1 overflow-y-auto p-2">
				{isPending ? (
					<Skeleton variant="rows" count={4} />
				) : isError ? (
					<ErrorState
						variant="row"
						title={m.workspace_git_load_failed()}
						description={errorMessage ?? ""}
						onRetry={onRetry}
					/>
				) : unavailable ? (
					<p className="p-2 text-xs text-muted-foreground">{m.workspace_git_unavailable()}</p>
				) : files.length === 0 ? (
					<p className="p-2 text-xs text-muted-foreground">{m.workspace_git_clean()}</p>
				) : (
					<ul className="space-y-0.5">
						{files.map((item) => {
							const { dir, name } = splitFilePath(item.path);
							const badge = gitStatusWord(item.status);
							const count = commentCounts.get(item.path) ?? 0;
							const isSelected = item.path === activePath;
							const isFileRead =
								readChecksums[item.path] !== undefined &&
								(item.path !== activePath || readChecksums[item.path] === activeChecksum);
							return (
								<li key={item.path}>
									<a
										href={`?view=changes&file=${encodeURIComponent(item.path)}`}
										aria-current={isSelected ? "true" : undefined}
										onClick={(event) => {
											event.preventDefault();
											onSelectFile(item.path);
										}}
										className={cn(
											"flex items-center gap-2 rounded-lg px-2.5 py-2 text-start transition-colors",
											isSelected ? "bg-accent-soft text-accent-ink" : "hover:bg-hover",
											isFileRead && !isSelected && "opacity-60",
										)}
									>
										<FileCode2
											aria-hidden="true"
											className="size-4 shrink-0 text-muted-foreground"
										/>
										<div className="min-w-0 flex-1">
											<div className="truncate font-mono text-sm font-medium text-ink">{name}</div>
											{dir ? (
												<div className="truncate font-mono text-xs text-muted-foreground">
													{dir}
												</div>
											) : null}
										</div>
										{count > 0 ? (
											<span className="inline-flex shrink-0 items-center gap-0.5 text-xs text-accent-ink tabular-nums">
												<MessageSquare aria-hidden="true" className="size-3" />
												{count}
											</span>
										) : null}
										{item.additions !== undefined && item.deletions !== undefined ? (
											<span className="flex shrink-0 items-center gap-1 font-mono text-xs tabular-nums">
												<span className="text-success">+{item.additions}</span>
												<span className="text-destructive">−{item.deletions}</span>
											</span>
										) : null}
										<span className={cn("shrink-0 text-xs", badge.className)}>{badge.label}</span>
									</a>
								</li>
							);
						})}
					</ul>
				)}
			</div>
		</aside>
	);
}
