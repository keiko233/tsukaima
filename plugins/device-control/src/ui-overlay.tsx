"use client";

import { definePluginOverlay } from "@tsukaima/sdk/ui";
import { lazy, Suspense } from "react";
import { i18n } from "./i18n.ts";
import { useFloatingViewers } from "./ui-viewer-store.ts";

const DeviceFloatingViewerHost = lazy(async () => {
	const module = await import("./ui-floating-viewer.tsx");
	return { default: module.DeviceFloatingViewerHost };
});

function DeviceFloatingViewerOverlay() {
	const viewers = useFloatingViewers();
	if (viewers.size === 0) return null;
	return (
		<Suspense fallback={null}>
			<DeviceFloatingViewerHost />
		</Suspense>
	);
}

export default definePluginOverlay({
	component: DeviceFloatingViewerOverlay,
	i18n,
});
