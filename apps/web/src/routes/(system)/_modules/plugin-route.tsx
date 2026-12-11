"use client";

import { useQuery } from "@tanstack/react-query";
import { Link, useParams } from "@tanstack/react-router";
import { Skeleton } from "@tsukaima/sdk/ui";
import { orpc } from "@/lib/api";
import { m } from "@/paraglide/messages";
import { PluginDetail } from "./plugin-detail";

export function PluginRoute() {
	const { pluginId } = useParams({ from: "/(system)/settings/plugins/$pluginId" });
	const pluginsQuery = useQuery(orpc.admin.plugins.list.queryOptions());
	const plugin = pluginsQuery.data?.find((candidate) => candidate.id === pluginId);

	if (pluginsQuery.isPending) {
		return <Skeleton className="h-56 w-full" />;
	}
	if (pluginsQuery.isError) {
		return <p className="text-sm text-destructive">{pluginsQuery.error.message}</p>;
	}
	if (plugin === undefined) {
		return (
			<div className="grid min-h-64 place-items-center border-t border-line text-center">
				<div className="space-y-2 p-6">
					<p className="text-lg font-semibold text-ink">{m.plugins_unknown()}</p>
					<p className="text-xs text-muted-foreground">{m.plugins_unknown_description()}</p>
					<Link className="text-xs text-primary underline-offset-4 hover:underline" to="/settings/plugins">
						{m.plugins_back_to_list()}
					</Link>
				</div>
			</div>
		);
	}
	return <PluginDetail plugin={plugin} />;
}
