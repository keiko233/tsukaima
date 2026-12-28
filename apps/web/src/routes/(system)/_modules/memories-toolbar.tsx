"use client";

import type { MemoryScope, MemoryStatus } from "@tsukaima/contracts";
import {
	Chip,
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
	Toolbar,
	ToolbarDivider,
} from "@tsukaima/ui";
import { m } from "@/paraglide/messages";
import { ProjectFilterChip } from "./memories-project-filter";

const SCOPE_CHIPS: readonly { readonly label: () => string; readonly scope?: MemoryScope }[] = [
	{ label: () => m.library_memories_scope_all() },
	{ label: () => m.library_memories_scope_user(), scope: "user" },
	{ label: () => m.library_memories_scope_conversation(), scope: "conversation" },
	{ label: () => m.library_memories_scope_project(), scope: "project" },
	{ label: () => m.library_memories_scope_persona(), scope: "persona" },
	{ label: () => m.library_memories_scope_global(), scope: "global" },
	{ label: () => m.library_memories_scope_ephemeral(), scope: "ephemeral" },
];

const KINDS = [
	"fact",
	"summary",
	"setting",
	"person",
	"preference",
	"style",
	"glossary",
	"todo",
	"event",
	"relationship",
	"observation",
] as const;

const STATUSES: readonly MemoryStatus[] = ["active", "pending", "rejected", "expired", "revoked"];

function memoryStatusLabel(status: MemoryStatus): string {
	switch (status) {
		case "active":
			return m.library_memories_status_active();
		case "pending":
			return m.library_memories_status_pending();
		case "rejected":
			return m.library_memories_status_rejected();
		case "expired":
			return m.library_memories_status_expired();
		case "revoked":
			return m.library_memories_status_revoked();
	}
}

export function MemoriesToolbar({
	scope,
	kind,
	status,
	projectFilter,
	onScopePick,
	onKindChange,
	onStatusPick,
}: {
	readonly scope: MemoryScope | "";
	readonly kind: string;
	readonly status: MemoryStatus | "";
	readonly projectFilter?: { readonly onClear: () => void; readonly projectId: string };
	readonly onScopePick: (scope: MemoryScope | undefined) => void;
	readonly onKindChange: (kind: string) => void;
	readonly onStatusPick: (status: MemoryStatus | undefined) => void;
}) {
	return (
		<Toolbar
			label={m.library_memories_filter_label()}
			className="px-6 max-md:px-3"
			leading={
				<>
					<div
						role="group"
						aria-label={m.memories_filter_scope()}
						className="flex min-w-0 max-w-full flex-nowrap items-center gap-1.5 overflow-x-auto max-md:w-full"
					>
						{SCOPE_CHIPS.map(({ label, scope: chipScope }) => (
							<Chip
								key={chipScope ?? "all"}
								className="shrink-0"
								selected={(chipScope ?? "") === scope}
								onSelectedChange={() => onScopePick(chipScope)}
							>
								{label()}
							</Chip>
						))}
					</div>
					<ToolbarDivider className="max-md:hidden" />
					<Select value={kind === "" ? "all" : kind} onValueChange={(v) => onKindChange(v === "all" ? "" : v)}>
						<SelectTrigger variant="chip" size="sm" aria-label={m.library_memories_filter_kind()}>
							<SelectValue>
								{kind
									? m.library_media_select_value({
											label: m.library_memories_filter_kind(),
											value: m.memories_kind({ kind }),
										})
									: m.library_memories_filter_kind()}
							</SelectValue>
						</SelectTrigger>
						<SelectContent>
							<SelectItem value="all" label={m.memories_filter_all_kinds()}>
								{m.memories_filter_all_kinds()}
							</SelectItem>
							{KINDS.map((entry) => (
								<SelectItem key={entry} value={entry} label={m.memories_kind({ kind: entry })}>
									{m.memories_kind({ kind: entry })}
								</SelectItem>
							))}
						</SelectContent>
					</Select>
					<Select
						value={status === "" ? "all" : status}
						onValueChange={(next) =>
							onStatusPick(next === "all" ? undefined : (next as MemoryStatus))
						}
					>
						<SelectTrigger variant="chip" size="sm" aria-label={m.library_memories_filter_status()}>
							<SelectValue>
								{status
									? m.library_media_select_value({
											label: m.library_memories_filter_status(),
											value: memoryStatusLabel(status),
										})
									: m.library_memories_filter_status()}
							</SelectValue>
						</SelectTrigger>
						<SelectContent>
							<SelectItem value="all" label={m.memories_filter_all_statuses()}>
								{m.memories_filter_all_statuses()}
							</SelectItem>
							{STATUSES.map((entry) => (
								<SelectItem key={entry} value={entry} label={memoryStatusLabel(entry)}>
									{memoryStatusLabel(entry)}
								</SelectItem>
							))}
						</SelectContent>
					</Select>
					{projectFilter !== undefined ? (
						<ProjectFilterChip projectId={projectFilter.projectId} onClear={projectFilter.onClear} />
					) : null}
				</>
			}
		/>
	);
}
