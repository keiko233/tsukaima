import { createFileRoute } from "@tanstack/react-router";
import { ArrowLeft } from "lucide-react";
import type { MemoryScope, MemoryStatus } from "@tsukaima/contracts";
import { Button, SegmentedControl } from "@tsukaima/ui";
import { m } from "@/paraglide/messages";
import { MemoriesPage } from "../(system)/_modules/memories-page";
import { clearProjectIdParam } from "../(system)/_modules/memories-project-filter";
import { useMediaQuery } from "../_modules/hooks/use-media-query";

interface MemoriesSearch {
	readonly projectId?: string;
	readonly scope?: MemoryScope;
	readonly status?: MemoryStatus;
}

const MAX_PROJECT_ID_LENGTH = 128;
const VALID_SCOPES = new Set<string>([
	"global",
	"persona",
	"user",
	"conversation",
	"project",
	"ephemeral",
]);
const VALID_STATUSES = new Set<string>(["active", "pending", "rejected", "expired", "revoked"]);

function LibraryMemoriesRoute() {
	const search = Route.useSearch();
	const navigate = Route.useNavigate();
	const compact = useMediaQuery("(max-width: 767px)");

	const clearProjectId = () => {
		void navigate({
			replace: true,
			search: (previous) => clearProjectIdParam(previous),
		});
	};

	const setScope = (scope: MemoryScope | undefined) => {
		void navigate({
			replace: true,
			search: (previous) => {
				const next = { ...previous };
				if (scope === undefined) delete next.scope;
				else next.scope = scope;
				return next;
			},
		});
	};

	const setStatus = (status: MemoryStatus | undefined) => {
		void navigate({
			replace: true,
			search: (previous) => {
				const next = { ...previous };
				if (status === undefined) delete next.status;
				else next.status = status;
				return next;
			},
		});
	};

	return (
		<div className="flex h-full min-h-0 flex-1 flex-col bg-background">
			{compact ? (
				<div className="flex shrink-0 flex-col gap-2 border-b border-border px-4 py-2">
					<Button
						className="-ml-2 self-start"
						leadingIcon={<ArrowLeft aria-hidden="true" />}
						onClick={() => void navigate({ to: "/library" })}
						size="sm"
						variant="ghost"
					>
						{m.shell_nav_library()}
					</Button>
					<SegmentedControl<"media" | "memories">
						value="memories"
						fullWidth
						aria-label={m.library_title()}
						onValueChange={(next) => {
							if (next === "media") {
								void navigate({ to: "/library/media" });
							}
						}}
						options={[
							{ value: "media", label: m.library_media_compact_segment_media() },
							{ value: "memories", label: m.library_media_compact_segment_memories() },
						]}
					/>
				</div>
			) : null}

			<MemoriesPage
				{...(search.scope === undefined ? {} : { initialScope: search.scope })}
				{...(search.status === undefined ? {} : { initialStatus: search.status })}
				onScopeChange={setScope}
				onStatusChange={setStatus}
				{...(search.projectId === undefined
					? {}
					: {
							projectFilter: {
								onClear: clearProjectId,
								projectId: search.projectId,
							},
						})}
			/>
		</div>
	);
}

export const Route = createFileRoute("/(library)/library/memories")({
	component: LibraryMemoriesRoute,
	validateSearch: (search: Record<string, unknown>): MemoriesSearch => {
		const projectId = typeof search.projectId === "string" ? search.projectId.trim() : undefined;
		return {
			...(projectId !== undefined &&
			projectId.length > 0 &&
			projectId.length <= MAX_PROJECT_ID_LENGTH
				? { projectId }
				: {}),
			...(typeof search.scope === "string" && VALID_SCOPES.has(search.scope)
				? { scope: search.scope as MemoryScope }
				: {}),
			...(typeof search.status === "string" && VALID_STATUSES.has(search.status)
				? { status: search.status as MemoryStatus }
				: {}),
		};
	},
});
