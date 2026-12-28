"use client";

import { useQuery } from "@tanstack/react-query";
import { Link, useNavigate, useParams, useSearch } from "@tanstack/react-router";
import { Puzzle } from "lucide-react";
import { useCallback } from "react";
import { Button, EmptyState, ErrorState, Skeleton } from "@tsukaima/ui";
import { orpc } from "@/lib/api";
import { errorMessage } from "@/lib/toast";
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
			// Push a history entry when entering or leaving a sub-view so browser Back returns cleanly.
			const pushHistory = view !== search.view;
			if (pluginIdOverride === "sticker-meme") {
				void navigate({
					replace: !pushHistory,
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
				replace: !pushHistory,
				search: {
					panel: panelId,
					...(view === undefined ? {} : { view }),
				},
				to: "/plugins/$pluginId",
			});
		},
		[navigate, pluginId, pluginIdOverride, search.view],
	);

	const handlePanelChange = useCallback(
		(panelId: string) => {
			handleNavigate(panelId, undefined);
		},
		[handleNavigate],
	);

	const handleSubViewChange = useCallback(
		(view: string | undefined) => {
			const pushHistory = view !== search.view;
			const nextSearch = {
				...(search.panel === undefined ? {} : { panel: search.panel }),
				...(view === undefined ? {} : { view }),
			};
			if (pluginIdOverride === "sticker-meme") {
				void navigate({ replace: !pushHistory, search: nextSearch, to: "/library/stickers" });
				return;
			}
			void navigate({
				params: { pluginId },
				replace: !pushHistory,
				search: nextSearch,
				to: "/plugins/$pluginId",
			});
		},
		[navigate, pluginId, pluginIdOverride, search.panel, search.view],
	);

	if (pluginsQuery.isPending) {
		return (
			<main className="flex min-h-0 min-w-0 flex-1 flex-col overflow-y-auto">
				<div className="mx-auto w-full max-w-form px-6 py-8 max-md:px-4">
					<Skeleton variant="form" count={4} />
				</div>
			</main>
		);
	}
	if (pluginsQuery.isError) {
		return (
			<main className="flex min-h-0 min-w-0 flex-1 flex-col overflow-y-auto">
				<div className="mx-auto w-full max-w-form px-6 py-8 max-md:px-4">
					<ErrorState
						variant="block"
						title={m.plugins_error_load_title()}
						description={errorMessage(pluginsQuery.error)}
						onRetry={() => void pluginsQuery.refetch()}
					/>
				</div>
			</main>
		);
	}
	if (plugin === undefined) {
		return (
			<main className="grid min-h-64 flex-1 place-items-center p-6">
				<EmptyState
					icon={<Puzzle aria-hidden="true" />}
					title={m.plugins_unknown()}
					description={m.plugins_unknown_description()}
					action={
						<Button variant="secondary" render={<Link to="/plugins" />}>
							{m.plugins_back_to_list()}
						</Button>
					}
				/>
			</main>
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
