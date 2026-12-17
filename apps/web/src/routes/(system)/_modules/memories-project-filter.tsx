import { X } from "lucide-react";
import { m } from "@/paraglide/messages";

export function ProjectFilterChip({
	onClear,
	projectId,
}: {
	readonly onClear: () => void;
	readonly projectId: string;
}) {
	return (
		<span className="inline-flex max-w-full items-center gap-1.5 rounded-full border border-border bg-card py-0.5 pr-1 pl-2.5 text-[11px] text-muted-foreground">
			<span className="shrink-0">{m.memories_filter_project()}</span>
			<span className="min-w-0 truncate font-mono text-ink" title={projectId}>
				{projectId}
			</span>
			<button
				type="button"
				aria-label={m.memories_filter_project_clear()}
				className="grid size-5 shrink-0 place-items-center rounded-full text-muted-foreground outline-none transition-colors hover:bg-muted hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring"
				onClick={onClear}
			>
				<X className="size-3" />
			</button>
		</span>
	);
}

export function clearProjectIdParam<TSearch extends { readonly projectId?: string }>(
	search: TSearch,
): Omit<TSearch, "projectId"> {
	const next = { ...search };
	delete (next as { projectId?: string }).projectId;
	return next;
}
