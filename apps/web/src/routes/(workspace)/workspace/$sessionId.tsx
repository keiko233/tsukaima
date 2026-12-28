import { createFileRoute } from "@tanstack/react-router";
import { WorkspacePage } from "../_modules/workspace-page";

export interface WorkspaceRouteSearch {
	readonly view?: "changes";
	readonly file?: string;
}

export const Route = createFileRoute("/(workspace)/workspace/$sessionId")({
	component: WorkspaceSessionRoute,
	validateSearch: (search: Record<string, unknown>): WorkspaceRouteSearch => ({
		...(search.view === "changes" ? { view: "changes" } : {}),
		...(typeof search.file === "string" && search.file.length > 0 ? { file: search.file } : {}),
	}),
});

function WorkspaceSessionRoute() {
	const { sessionId } = Route.useParams();
	const { view, file } = Route.useSearch();
	return <WorkspacePage sessionId={sessionId} view={view} selectedFile={file} />;
}
