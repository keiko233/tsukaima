"use client";

import { useQuery } from "@tanstack/react-query";
import { Link, useNavigate, useParams, useSearch } from "@tanstack/react-router";
import { useCallback } from "react";
import { Skeleton } from "@tsukaima/sdk/ui";
import { orpc } from "@/lib/api";
import { m } from "@/paraglide/messages";
import { PluginDetail } from "./plugin-detail";

export function PluginRoute({ pluginIdOverride }: { readonly pluginIdOverride?: string } = {}) {
	const params = useParams({ strict: false }) as { readonly pluginId?: string };
	const pluginId = pluginIdOverride ?? params.pluginId ?? "";
	const search = useSearch({ strict: false }) as { readonly panel?: string; readonly view?: string };
	const navigate = useNavigate();
	const pluginsQuery = useQuery(orpc.admin.plugins.list.queryOptions());
	const plugin = pluginsQuery.data?.find((candidate) => candidate.id === pluginId);

	const handleNavigate = useCallback(
		(panelId: string, view?: string) => {
			if (pluginIdOverride === "sticker-meme") {
				void navigate({
					replace: true,
					search: {
						panel: panelId,
						...(view === undefined ? {} : { view }),
					},
					to: "/library/stickers",
				});
				return;
			}
			void navigate({
				params: { pluginId },
				replace: true,
				search: {
					panel: panelId,
					...(view === undefined ? {} : { view }),
				},
				to: "/plugins/$pluginId",
			});
		},
		[navigate, pluginId, pluginIdOverride],
	);

	const handlePanelChange = useCallback(
		(panelId: string) => {
			handleNavigate(panelId, undefined);
		},
		[handleNavigate],
	);

	const handleSubViewChange = useCallback(
		(view: string | undefined) => {
			const nextSearch = {
				...(search.panel === undefined ? {} : { panel: search.panel }),
				...(view === undefined ? {} : { view }),
			};
			if (pluginIdOverride === "sticker-meme") {
				void navigate({ replace: true, search: nextSearch, to: "/library/stickers" });
				return;
			}
			void navigate({
				params: { pluginId },
				replace: true,
				search: nextSearch,
				to: "/plugins/$pluginId",
			});
		},
		[navigate, pluginId, pluginIdOverride, search.panel],
	);

	if (pluginsQuery.isPending) {
		return (
			<div className="mx-auto w-full max-w-4xl px-4 pt-8 sm:px-8">
				<Skeleton className="h-56 w-full" />
			</div>
		);
	}
	if (pluginsQuery.isError) {
		return (
			<div className="mx-auto w-full max-w-4xl px-4 pt-8 sm:px-8">
				<p className="text-base text-destructive">{pluginsQuery.error.message}</p>
			</div>
		);
	}
	if (plugin === undefined) {
		return (
			<div className="grid min-h-64 flex-1 place-items-center text-center">
				<div className="flex flex-col gap-2 p-6">
					<p className="text-lg font-semibold text-ink">{m.plugins_unknown()}</p>
					<p className="text-xs text-muted-foreground">{m.plugins_unknown_description()}</p>
					<Link className="text-xs text-accent-ink underline-offset-4 hover:underline" to="/plugins">
						{m.plugins_back_to_list()}
					</Link>
				</div>
			</div>
		);
	}
	return (
		<PluginDetail
			activePanelId={search.panel}
			onNavigate={handleNavigate}
			onPanelChange={handlePanelChange}
			onSubViewChange={handleSubViewChange}
			plugin={plugin}
			subView={search.view}
		/>
	);
}
