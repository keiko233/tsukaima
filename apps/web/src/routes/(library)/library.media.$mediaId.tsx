import { createFileRoute } from "@tanstack/react-router";
import { MediaDetailPage } from "./_modules/media-detail-page";

function LibraryMediaDetailRoute() {
	const { mediaId } = Route.useParams();
	return <MediaDetailPage mediaId={mediaId} />;
}

export const Route = createFileRoute("/(library)/library/media/$mediaId")({
	component: LibraryMediaDetailRoute,
});
