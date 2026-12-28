"use client";

import { useMemo } from "react";
import { parseUnifiedDiff } from "@/lib/workspace-diff";
import { cn } from "@tsukaima/ui/lib/utils";

/**
 * Compact unified diff preview for RunLedger tool steps (P-WS-05).
 */
export function WorkspaceInlineDiff({
	diff,
	maxLines = 80,
}: {
	readonly diff: string;
	readonly maxLines?: number;
}) {
	const parsed = useMemo(() => parseUnifiedDiff(diff), [diff]);
	const bodyLines = useMemo(
		() => parsed.lines.filter((line) => line.kind !== "meta"),
		[parsed.lines],
	);
	const shown = bodyLines.slice(0, maxLines);
	const omitted = bodyLines.length - shown.length;

	return (
		<div className="overflow-hidden rounded-md border border-border bg-card">
			<div className="flex items-center justify-between gap-2 border-b border-border bg-sunk px-2.5 py-1 text-xs">
				<span className="min-w-0 truncate font-mono text-ink-soft">
					{parsed.filePath ?? "diff"}
				</span>
				<span className="flex shrink-0 items-center gap-1.5 font-mono tabular-nums">
					<span className="text-success">+{parsed.stats.additions}</span>
					<span className="text-destructive">−{parsed.stats.deletions}</span>
				</span>
			</div>
			<div className="max-h-72 overflow-auto font-mono text-xs leading-5">
				{shown.map((line) => (
					<div
						key={line.id}
						className={cn(
							"flex min-w-max gap-2 px-2.5",
							line.kind === "add" && "bg-success-soft text-ink",
							line.kind === "del" && "bg-destructive-soft text-ink",
							line.kind === "hunk" && "bg-sunk text-muted-foreground",
							line.kind === "context" && "text-ink-soft",
						)}
					>
						<span
							aria-hidden="true"
							className={cn(
								"w-3 shrink-0 select-none text-center",
								line.kind === "add" && "text-success",
								line.kind === "del" && "text-destructive",
							)}
						>
							{line.kind === "add" ? "+" : line.kind === "del" ? "−" : " "}
						</span>
						<span className="whitespace-pre">{line.text}</span>
					</div>
				))}
				{omitted > 0 ? (
					<div className="border-t border-border bg-sunk px-2.5 py-1 text-xs text-muted-foreground">
						+{omitted}
					</div>
				) : null}
			</div>
		</div>
	);
}
