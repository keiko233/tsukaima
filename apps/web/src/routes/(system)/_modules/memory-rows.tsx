import { Pin } from "lucide-react";
import type { ReactNode } from "react";
import type { MemoryRow } from "@tsukaima/contracts";

/** Pure row renderer shared by the memories page and its WebUI smoke test. */
export function MemoryRows({
	actions,
	emptyLabel = "No memories match these filters.",
	memories,
}: {
	/** Per-memory controls, rendered inside the row so they stay next to their memory. */
	readonly actions?: (memory: MemoryRow) => ReactNode;
	readonly emptyLabel?: string;
	readonly memories: readonly MemoryRow[];
}) {
	if (memories.length === 0) {
		return (
			<p className="border-t border-border py-4 text-[11px] text-muted-foreground">{emptyLabel}</p>
		);
	}
	return (
		<ul>
			{memories.map((memory) => (
				<li
					key={memory.id}
					data-memory-id={memory.id}
					className="flex flex-col gap-1.5 border-t border-border py-3 last:border-b"
				>
					<div className="flex flex-wrap items-center gap-x-2 gap-y-1 font-mono text-[11px] text-muted-foreground">
						<span className="tracking-wide uppercase">
							{memory.scope}/{memory.kind}
						</span>
						{memory.scope === "project" && memory.projectId !== null ? (
							<>
								<span aria-hidden="true">·</span>
								<span className="min-w-0 truncate" title={memory.projectId}>
									{memory.projectId}
								</span>
							</>
						) : null}
						<span aria-hidden="true">·</span>
						<span>{memory.status}</span>
						{memory.pinned ? <Pin className="size-3 text-accent-ink" aria-label="Pinned" /> : null}
						<span className="tabular-nums">{memory.confidence.toFixed(2)}</span>
						<span className="min-w-0 truncate text-muted-foreground">{memory.id}</span>
						<span className="ms-auto tabular-nums text-muted-foreground">{memory.updatedAt}</span>
					</div>
					<p className="break-words text-sm text-ink">{memory.summary}</p>
					{memory.content !== memory.summary ? (
						<p className="break-words text-xs text-muted-foreground">{memory.content}</p>
					) : null}
					{actions === undefined ? null : (
						<div className="flex flex-wrap items-center gap-1">{actions(memory)}</div>
					)}
				</li>
			))}
		</ul>
	);
}
