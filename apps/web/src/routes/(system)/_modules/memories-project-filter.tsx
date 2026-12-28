import { Chip } from "@tsukaima/ui";
import { m } from "@/paraglide/messages";

export function ProjectFilterChip({
	onClear,
	projectId,
}: {
	readonly onClear: () => void;
	readonly projectId: string;
}) {
	return (
		<Chip
			selected
			onRemove={onClear}
			removeLabel={m.memories_filter_project_clear()}
		>
			<span>{m.memories_filter_project()}: </span>
			<span className="font-mono">{projectId}</span>
		</Chip>
	);
}

export function clearProjectIdParam<TSearch extends { readonly projectId?: string }>(
	search: TSearch,
): Omit<TSearch, "projectId"> {
	const next = { ...search };
	delete (next as { projectId?: string }).projectId;
	return next;
}
