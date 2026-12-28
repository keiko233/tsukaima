import { createFileRoute } from "@tanstack/react-router";
import { Spinner } from "@tsukaima/ui";
import { lazy, Suspense } from "react";
import type { GallerySearchParams } from "./dev/_modules/gallery-types";

const LazyComponentGalleryPage = lazy(() =>
	import("./dev/_modules/gallery-page").then((mod) => ({ default: mod.ComponentGalleryPage })),
);

function parseSearch(raw: Record<string, unknown>): GallerySearchParams {
	const result: GallerySearchParams = {};
	if (raw.theme === "light" || raw.theme === "dark") result.theme = raw.theme;
	if (raw.width === "desktop" || raw.width === "390") result.width = raw.width;
	if (raw.lang === "en" || raw.lang === "zh-cn") result.lang = raw.lang;
	if (typeof raw.open === "string" && raw.open.length > 0) result.open = raw.open;
	return result;
}

function GalleryRouteFallback() {
	return (
		<div className="grid h-full place-items-center bg-background">
			<Spinner size={16} label="Loading" />
		</div>
	);
}

function GalleryRoute() {
	return (
		<Suspense fallback={<GalleryRouteFallback />}>
			<LazyComponentGalleryPage />
		</Suspense>
	);
}

export const Route = createFileRoute("/dev/components")({
	validateSearch: parseSearch,
	component: GalleryRoute,
});
