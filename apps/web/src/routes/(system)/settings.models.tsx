import { Outlet, createFileRoute } from "@tanstack/react-router";

export const Route = createFileRoute("/(system)/settings/models")({
	component: () => (
		<div className="flex min-h-0 flex-1 flex-col overflow-hidden">
			<Outlet />
		</div>
	),
});
