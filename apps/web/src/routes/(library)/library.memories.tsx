import { createFileRoute } from "@tanstack/react-router";
import { ArrowLeft } from "lucide-react";
import type { MemoryScope, MemoryStatus } from "@tsukaima/contracts";
import { Button } from "@tsukaima/ui";
import { m } from "@/paraglide/messages";
import { MemoriesPage } from "../(system)/_modules/memories-page";
import { clearProjectIdParam } from "../(system)/_modules/memories-project-filter";
import { useShellNavigation } from "../_modules/shell/shell-navigation";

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
	const { mobile, showSidebar } = useShellNavigation();
	const clearProjectId = () => {
		void navigate({
			replace: true,
			search: (previous) => clearProjectIdParam(previous),
		});
	};
	return (
		<div className="min-h-0 flex-1 overflow-y-auto">
			<div className="mx-auto w-full max-w-5xl px-4 pt-6 pb-16 sm:px-8 md:pt-10">
				{mobile ? (
					<Button
						className="mb-3 -ml-2"
						leadingIcon={<ArrowLeft />}
						onClick={showSidebar}
						size="sm"
						variant="ghost"
					>
						{m.shell_nav_library()}
					</Button>
				) : null}
				<MemoriesPage
					{...(search.scope === undefined ? {} : { initialScope: search.scope })}
					{...(search.status === undefined ? {} : { initialStatus: search.status })}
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
