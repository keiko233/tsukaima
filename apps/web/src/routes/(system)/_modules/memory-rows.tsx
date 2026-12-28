import { Brain, Hand, Pin } from "lucide-react";
import type { ReactNode } from "react";
import type { MemoryRow } from "@tsukaima/contracts";
import { EmptyState, ListRow, StatusBadge, Tag } from "@tsukaima/ui";
import { statusFromMemory } from "@/lib/status";
import { m } from "@/paraglide/messages";
import { formatTimestamp } from "../../_modules/lib/format";

function memoryScopeLabel(scope: MemoryRow["scope"]): string {
	switch (scope) {
		case "user":
			return m.library_memories_scope_user();
		case "conversation":
			return m.library_memories_scope_conversation();
		case "project":
			return m.library_memories_scope_project();
		case "persona":
			return m.library_memories_scope_persona();
		case "global":
			return m.library_memories_scope_global();
		case "ephemeral":
			return m.library_memories_scope_ephemeral();
	}
}

/** Pure row renderer shared by the memories page and its WebUI smoke test. */
export function MemoryRows({
	actions,
	chatTitleBySessionId,
	emptyLabel = "No memories match these filters.",
	memories,
	userNameById,
}: {
	readonly actions?: (memory: MemoryRow) => ReactNode;
	readonly chatTitleBySessionId?: ReadonlyMap<string, string>;
	readonly emptyLabel?: string;
	readonly memories: readonly MemoryRow[];
	readonly userNameById?: ReadonlyMap<string, string>;
}) {
	if (memories.length === 0) {
		return <EmptyState title={emptyLabel} />;
	}
	return (
		<ul>
			{memories.map((memory) => {
				const statusInfo = statusFromMemory(memory.status);
				const showStatusBadge =
					statusInfo !== null && memory.status !== "pending";
				const subjectLabel =
					memory.scope === "project" && memory.projectId
						? memory.projectId
						: memory.subjectUserId
							? (userNameById?.get(memory.subjectUserId) ?? memory.subjectUserId)
							: memory.conversationId
								? (chatTitleBySessionId?.get(memory.conversationId) ?? memory.conversationId)
								: null;
				const confidencePercent = Math.round(memory.confidence * 100);
				const showLowConfidence = confidencePercent < 60;

				const leadingIcon =
					memory.status === "pending" ? (
						<Hand aria-hidden="true" className="size-4 text-warning" />
					) : memory.pinned ? (
						<Pin aria-hidden="true" className="size-4 text-accent-ink" />
					) : (
						<Brain aria-hidden="true" className="size-4 text-muted-foreground" />
					);

				return (
					<ListRow
						key={memory.id}
						variant="page"
						descriptionLines="auto"
						data-memory-id={memory.id}
						leading={leadingIcon}
						title={
							<span className="flex min-w-0 items-center gap-2">
								<span className="min-w-0 truncate">{memory.summary}</span>
								{showStatusBadge && statusInfo !== null ? (
									<StatusBadge state={statusInfo.state} label={statusInfo.label} />
								) : null}
							</span>
						}
						description={
							<span className="flex flex-col gap-1.5">
								{memory.content !== memory.summary ? (
									<span className="line-clamp-2 wrap-anywhere text-sm text-muted-foreground">
										{memory.content}
									</span>
								) : null}
								<span className="flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-muted-foreground">
									<Tag>{memoryScopeLabel(memory.scope)}</Tag>
									{subjectLabel ? (
										<span className="max-w-48 truncate" title={subjectLabel}>
											{subjectLabel}
										</span>
									) : null}
									{memory.createdBy === "user" ? (
										<span>{m.library_memories_created_by_user()}</span>
									) : null}
									{showLowConfidence ? (
										<span className="text-warning tabular-nums">
											{m.library_memories_confidence({ percent: confidencePercent })}
										</span>
									) : null}
									<span className="tabular-nums">{formatTimestamp(memory.updatedAt)}</span>
								</span>
							</span>
						}
						actions={actions === undefined ? undefined : actions(memory)}
					/>
				);
			})}
		</ul>
	);
}
