import { createFileRoute } from "@tanstack/react-router";
import { parseMediaSearch, type MediaSearch } from "./_modules/media-helpers";
import { MediaListPage } from "./_modules/media-list-page";

function LibraryMediaRoute() {
	const search = Route.useSearch();
	return <MediaListPage search={search} />;
}

export const Route = createFileRoute("/(library)/library/media/")({
	component: LibraryMediaRoute,
	validateSearch: (search: Record<string, unknown>): MediaSearch => parseMediaSearch(search),
});
