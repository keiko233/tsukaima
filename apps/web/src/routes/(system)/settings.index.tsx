import { createFileRoute, Navigate, redirect } from "@tanstack/react-router";
import { useMediaQuery } from "../_modules/hooks/use-media-query";

function SettingsIndexRoute() {
	const desktop = useMediaQuery("(min-width: 768px)");
	if (desktop) {
		return <Navigate replace to="/settings/models" />;
	}
	return null;
}

export const Route = createFileRoute("/(system)/settings/")({
	beforeLoad: ({ search }) => {
		if (
			typeof window !== "undefined" &&
			typeof window.matchMedia === "function" &&
			window.matchMedia("(min-width: 768px)").matches
		) {
			throw redirect({ replace: true, search, to: "/settings/models" });
		}
	},
	component: SettingsIndexRoute,
});
