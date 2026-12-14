import { createFileRoute } from "@tanstack/react-router";
import { ArrowLeft } from "lucide-react";
import type { MemoryScope, MemoryStatus } from "@tsukaima/contracts";
import { Button } from "@tsukaima/sdk/ui";
import { m } from "@/paraglide/messages";
import { useShellNavigation } from "../_modules/shell/admin-shell";
import { MemoriesPage } from "./_modules/memories-page";

interface MemoriesSearch {
	readonly scope?: MemoryScope;
	readonly status?: MemoryStatus;
}

const VALID_SCOPES = new Set<string>([
	"global",
	"persona",
	"user",
	"conversation",
	"project",
	"ephemeral",
]);
const VALID_STATUSES = new Set<string>(["active", "pending", "rejected", "expired", "revoked"]);

function MemoriesWorkspaceRoute() {
	const search = Route.useSearch();
	const { mobile, showSidebar } = useShellNavigation();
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
						{m.nav_memories()}
					</Button>
				) : null}
				<MemoriesPage
					{...(search.scope === undefined ? {} : { initialScope: search.scope })}
					{...(search.status === undefined ? {} : { initialStatus: search.status })}
				/>
			</div>
		</div>
	);
}

export const Route = createFileRoute("/(system)/memories")({
	component: MemoriesWorkspaceRoute,
	validateSearch: (search: Record<string, unknown>): MemoriesSearch => ({
		...(typeof search.scope === "string" && VALID_SCOPES.has(search.scope)
			? { scope: search.scope as MemoryScope }
			: {}),
		...(typeof search.status === "string" && VALID_STATUSES.has(search.status)
			? { status: search.status as MemoryStatus }
			: {}),
	}),
});
