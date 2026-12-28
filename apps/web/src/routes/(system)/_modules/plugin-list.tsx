"use client";

import { useQuery } from "@tanstack/react-query";
import { Link, useNavigate } from "@tanstack/react-router";
import { Pin, Puzzle, RefreshCw, Search } from "lucide-react";
import { useMemo, useState } from "react";
import type { PluginUiSurface } from "@tsukaima/sdk/ui";
import {
	Button,
	Chip,
	EmptyState,
	ErrorState,
	IconButton,
	Input,
	PageHeader,
	SettingsGroup,
	Skeleton,
	StatusBadge,
	Switch,
	Tag,
	Tooltip,
} from "@tsukaima/ui";
import { orpc, type PluginRow } from "@/lib/api";
import { togglePinnedPlugin, usePinnedPlugins } from "@/lib/pinned-plugins";
import { errorMessage, useToast } from "@/lib/toast";
import { useConnection } from "@/lib/use-event-stream";
import { m } from "@/paraglide/messages";
import { PluginPanelIconGlyph } from "../../_modules/shell/plugin-icon";
import {
	PLUGIN_GROUP_ORDER,
	isPluginPinnable,
	pluginGroup,
	pluginGroupLabel,
	pluginKindLabel,
	pluginProblem,
	pluginRailIcon,
	pluginStatusPresentation,
	pluginSurface,
	pluginSurfaceLabel,
	providesChannel,
	sortPluginsByProblem,
	type PluginGroupId,
} from "./plugin-groups";
import { usePluginToggle } from "./use-plugin-toggle";

function PluginListRow({ plugin }: { readonly plugin: PluginRow }) {
	const toast = useToast();
	const { disconnected } = useConnection();
	const pinnedIds = usePinnedPlugins();
	const setEnabled = usePluginToggle(plugin);

	const enabled = plugin.enabled === 1;
	const status = pluginStatusPresentation(plugin);
	const pinnable = isPluginPinnable(plugin);
	const isPinned = pinnedIds.includes(plugin.id);
	const summary =
		plugin.status?.summary && plugin.status.summary.trim().length > 0
			? plugin.status.summary
			: `${plugin.version}${plugin.kind === "builtin" ? "" : ` · ${pluginKindLabel(plugin.kind)}`}`;

	const handleTogglePin = () => {
		const nextPinned = togglePinnedPlugin(plugin.id);
		toast.show({
			title: nextPinned
				? m.plugins_undo_pinned({ name: plugin.name })
				: m.plugins_undo_unpinned({ name: plugin.name }),
			undo: () => {
				togglePinnedPlugin(plugin.id);
			},
		});
	};

	return (
		<li className="flex min-h-16 flex-wrap items-center gap-3 px-4 py-2.5 transition-colors duration-120 hover:bg-hover sm:flex-nowrap">
			<span
				aria-hidden="true"
				className="grid size-9 shrink-0 place-items-center rounded-lg bg-sunk text-ink-soft"
			>
				<PluginPanelIconGlyph className="size-4.5" icon={pluginRailIcon(plugin.id)} />
			</span>
			<Link
				className="flex min-w-0 flex-1 flex-col gap-0.5 rounded-md focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring max-sm:basis-[calc(100%-3.5rem)]"
				params={{ pluginId: plugin.id }}
				to="/plugins/$pluginId"
			>
				<Tooltip content={plugin.name} side="top">
					<span className="truncate text-base font-medium text-ink">{plugin.name}</span>
				</Tooltip>
				<span className="line-clamp-2 text-xs text-muted-foreground">{summary}</span>
			</Link>
			<div className="flex shrink-0 items-center gap-2 max-sm:w-full max-sm:justify-end max-sm:ps-12">
				{enabled ? (
					status !== null ? (
						<StatusBadge
							state={status.state}
							{...(status.label === undefined ? {} : { label: status.label })}
						/>
					) : null
				) : (
					<Tag>{m.plugins_tag_disabled()}</Tag>
				)}
				{pinnable ? (
					<IconButton
						label={isPinned ? m.plugins_unpin() : m.plugins_pin()}
						icon={<Pin aria-hidden="true" />}
						pressed={isPinned}
						size="sm"
						onClick={handleTogglePin}
					/>
				) : null}
				<Switch
					aria-label={`${m.plugins_enable()} ${plugin.name}`}
					checked={enabled}
					disabled={disconnected || setEnabled.isPending}
					loading={setEnabled.isPending}
					onCheckedChange={(next) => setEnabled.mutate({ enabled: next, pluginId: plugin.id })}
				/>
			</div>
		</li>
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
	const navigate = useNavigate();
	const { disconnected } = useConnection();
	const pluginsQuery = useQuery(orpc.admin.plugins.list.queryOptions());
	const [search, setSearch] = useState("");

	const allPlugins = pluginsQuery.data ?? [];
	const attentionCount = useMemo(
		() => allPlugins.filter((plugin) => pluginProblem(plugin) !== null).length,
		[allPlugins],
	);

	const grouped = useMemo(() => {
		const query = search.trim().toLowerCase();
		const groups = new Map<PluginGroupId, PluginRow[]>();
		for (const plugin of allPlugins) {
			if (channelsOnly && !providesChannel(plugin)) continue;
			if (surfaceFilter !== undefined && pluginSurface(plugin) !== surfaceFilter) continue;
			if (
				query.length > 0 &&
				!plugin.id.toLowerCase().includes(query) &&
				!plugin.name.toLowerCase().includes(query) &&
				!(plugin.status?.summary ?? "").toLowerCase().includes(query)
			) {
				continue;
			}
			const group = pluginGroup(plugin);
			groups.set(group, [...(groups.get(group) ?? []), plugin]);
		}
		return PLUGIN_GROUP_ORDER.flatMap((group) => {
			const rows = groups.get(group);
			return rows === undefined ? [] : [{ group, rows: sortPluginsByProblem(rows) }];
		});
	}, [allPlugins, channelsOnly, search, surfaceFilter]);

	const hasFilter = search.trim().length > 0 || surfaceFilter !== undefined || channelsOnly;
	const meta = pluginsQuery.isSuccess
		? [
				m.plugins_list_count({ count: allPlugins.length }),
				...(attentionCount > 0
					? [m.plugins_list_attention({ count: attentionCount })]
					: []),
			]
		: undefined;

	const clearFilters = () => {
		setSearch("");
		if (surfaceFilter !== undefined) {
			void navigate({ replace: true, search: {}, to: "/plugins" });
		}
	};

	return (
		<div className="flex min-h-0 flex-1 flex-col overflow-hidden bg-background">
			<PageHeader
				list
				title={title}
				{...(meta === undefined ? {} : { meta })}
				extra={
					<Input
						type="search"
						aria-label={m.plugins_search_placeholder()}
						placeholder={m.plugins_search_placeholder()}
						value={search}
						onValueChange={setSearch}
						onKeyDown={(event) => {
							if (event.key === "Escape" && search.length > 0) {
								event.stopPropagation();
								setSearch("");
							}
						}}
						leadingIcon={<Search aria-hidden="true" />}
						className="w-56 max-md:w-full"
					/>
				}
				actions={[
					{
						id: "refresh",
						label: m.plugins_refresh_status(),
						icon: <RefreshCw aria-hidden="true" />,
						disabled: disconnected,
						loading: pluginsQuery.isFetching && !pluginsQuery.isPending,
						onSelect: () => {
							void pluginsQuery.refetch();
						},
					},
				]}
			/>
			<div className="min-h-0 flex-1 overflow-y-auto">
				<div className="mx-auto flex w-full max-w-wide flex-col gap-6 px-6 py-5 max-md:px-4">
					{surfaceFilter !== undefined ? (
						<div className="flex items-center gap-2">
							<Chip
								selected
								onRemove={() => {
									void navigate({ replace: true, search: {}, to: "/plugins" });
								}}
								removeLabel={m.plugins_surface_filter_remove({
									surface: pluginSurfaceLabel(surfaceFilter),
								})}
							>
								{pluginSurfaceLabel(surfaceFilter)}
							</Chip>
						</div>
					) : null}

					{pluginsQuery.isPending ? (
						<Skeleton variant="rows" count={6} />
					) : pluginsQuery.isError ? (
						<ErrorState
							variant="block"
							title={m.plugins_error_load_title()}
							description={errorMessage(pluginsQuery.error)}
							onRetry={() => void pluginsQuery.refetch()}
						/>
					) : allPlugins.length === 0 ? (
						<EmptyState
							icon={<Puzzle aria-hidden="true" />}
							title={m.plugins_empty()}
						/>
					) : grouped.length === 0 ? (
						<EmptyState
							icon={<Search aria-hidden="true" />}
							title={m.plugins_no_matches()}
							action={
								hasFilter ? (
									<Button variant="secondary" onClick={clearFilters}>
										{m.plugins_clear_search()}
									</Button>
								) : undefined
							}
						/>
					) : (
						grouped.map(({ group, rows }) => (
							<SettingsGroup key={group} title={pluginGroupLabel(group)}>
								<ul className="divide-y divide-border">
									{rows.map((plugin) => (
										<PluginListRow key={plugin.id} plugin={plugin} />
									))}
								</ul>
							</SettingsGroup>
						))
					)}
				</div>
			</div>
		</div>
	);
}
