"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { Pin, Search } from "lucide-react";
import { useMemo, useState } from "react";
import type { PluginUiSurface } from "@tsukaima/sdk/ui";
import { Button, Skeleton } from "@tsukaima/sdk/ui";
import { EditorialGroup, EditorialSwitch } from "@tsukaima/ui";
import { Input } from "@tsukaima/ui/components/motion/input";
import { cn } from "@tsukaima/ui/lib/utils";
import { orpc, type PluginRow } from "@/lib/api";
import { togglePinnedPlugin, usePinnedPlugins } from "@/lib/pinned-plugins";
import { errorMessage, useToast } from "@/lib/toast";
import { m } from "@/paraglide/messages";
import { PluginPanelIconGlyph } from "../../_modules/shell/plugin-icon";
import { SystemPage } from "./page-header";
import {
	isPluginPinnable,
	PLUGIN_SURFACE_ORDER,
	pluginKindLabel,
	pluginProblem,
	pluginRailIcon,
	pluginSurface,
	pluginSurfaceLabel,
	providesChannel,
} from "./plugin-groups";

export function PluginRowItem({ plugin }: { plugin: PluginRow }) {
	const toast = useToast();
	const queryClient = useQueryClient();
	const pinnedIds = usePinnedPlugins();
	const setEnabled = useMutation(
		orpc.admin.plugins.setEnabled.mutationOptions({
			onError: (error) =>
				toast.error(m.plugins_toggle_failed(), { description: errorMessage(error) }),
			onSuccess: async () => {
				toast.success(m.plugins_toggle_updated());
				await queryClient.invalidateQueries({ queryKey: orpc.admin.plugins.key() });
				await queryClient.invalidateQueries({ queryKey: orpc.admin.diagnostics.key() });
			},
		}),
	);
	const problem = pluginProblem(plugin);
	const pinnable = isPluginPinnable(plugin);
	const isPinned = pinnedIds.includes(plugin.id);

	return (
		<div className="flex min-h-[56px] flex-wrap items-center gap-3.5 border-t border-border py-3 first:border-t-0">
			<span className="grid size-8 shrink-0 place-items-center rounded-lg bg-line2 text-ink-soft">
				<PluginPanelIconGlyph className="size-4" icon={pluginRailIcon(plugin.id)} />
			</span>
			<Link
				className="min-w-40 flex-1 outline-none focus-visible:underline"
				params={{ pluginId: plugin.id }}
				to="/plugins/$pluginId"
			>
				<span className="block truncate text-[13px] font-medium text-ink">{plugin.name}</span>
				<span className="block truncate font-mono text-xs text-muted-foreground">
					{plugin.version}
					{plugin.kind === "builtin" ? "" : ` · ${pluginKindLabel(plugin.kind)}`}
				</span>
			</Link>
			{problem === null ? null : (
				<span className={cn("text-xs", problem.tone === "amber" ? "text-warning" : "text-destructive")}>
					{problem.text}
				</span>
			)}
			{pinnable ? (
				<Button
					aria-label={isPinned ? m.plugins_unpin() : m.plugins_pin()}
					aria-pressed={isPinned}
					size="sm"
					variant={isPinned ? "secondary" : "ghost"}
					onClick={() => togglePinnedPlugin(plugin.id)}
				>
					<Pin className="size-3.5" />
				</Button>
			) : null}
			<EditorialSwitch
				aria-label={`${m.plugins_enable()} ${plugin.name}`}
				checked={plugin.enabled === 1}
				disabled={setEnabled.isPending}
				onCheckedChange={(enabled) => setEnabled.mutate({ enabled, pluginId: plugin.id })}
			/>
		</div>
	);
}

export function PluginListPage({
	channelsOnly = false,
	surfaceFilter,
	title,
}: {
	readonly channelsOnly?: boolean;
	readonly surfaceFilter?: PluginUiSurface;
	readonly title: string;
}) {
	const pluginsQuery = useQuery(orpc.admin.plugins.list.queryOptions());
	const [search, setSearch] = useState("");
	const grouped = useMemo(() => {
		const query = search.trim().toLowerCase();
		const groups = new Map<PluginUiSurface, PluginRow[]>();
		for (const plugin of pluginsQuery.data ?? []) {
			if (channelsOnly && !providesChannel(plugin)) continue;
			const surface = pluginSurface(plugin);
			if (surfaceFilter !== undefined && surface !== surfaceFilter) continue;
			if (
				query.length > 0 &&
				!plugin.id.toLowerCase().includes(query) &&
				!plugin.name.toLowerCase().includes(query)
			) {
				continue;
			}
			groups.set(surface, [...(groups.get(surface) ?? []), plugin]);
		}
		return PLUGIN_SURFACE_ORDER.flatMap((surface) => {
			const rows = groups.get(surface);
			return rows === undefined ? [] : [{ rows, surface }];
		});
	}, [channelsOnly, pluginsQuery.data, search, surfaceFilter]);

	return (
		<div className="min-h-0 flex-1 overflow-y-auto">
			<div className="mx-auto w-full max-w-4xl px-4 pt-6 pb-16 sm:px-8 md:pt-10">
				<SystemPage
					title={title}
					actions={
						<Input
							aria-label={m.plugins_search_placeholder()}
							placeholder={m.plugins_search_placeholder()}
							value={search}
							onChange={setSearch}
							leftIcon={<Search />}
							classNames={{ field: "h-8 w-56 rounded-lg", input: "text-[13px]", root: "gap-0" }}
						/>
					}
				>
					{pluginsQuery.isPending ? (
						<div className="flex flex-col gap-2">
							<Skeleton className="h-14 w-full" />
							<Skeleton className="h-14 w-full" />
						</div>
					) : pluginsQuery.isError ? (
						<p className="text-sm text-destructive">{pluginsQuery.error.message}</p>
					) : grouped.length === 0 ? (
						<p className="py-8 text-center text-[13px] text-muted-foreground">
							{search.length === 0 ? m.plugins_empty() : m.plugins_no_matches()}
						</p>
					) : (
						<div className="flex flex-col gap-8">
							{grouped.map(({ rows, surface }) => (
								<EditorialGroup framed key={surface} title={pluginSurfaceLabel(surface)}>
									{rows.map((plugin) => (
										<PluginRowItem key={plugin.id} plugin={plugin} />
									))}
								</EditorialGroup>
							))}
						</div>
					)}
				</SystemPage>
			</div>
		</div>
	);
}
