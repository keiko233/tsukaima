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
import { client, orpc, type PluginRow } from "@/lib/api";
import { togglePinnedPlugin, usePinnedPlugins } from "@/lib/pinned-plugins";
import { errorMessage, useToast } from "@/lib/toast";
import { useConnection } from "@/lib/use-event-stream";
import { m } from "@/paraglide/messages";
import { hasPluginUi } from "@/plugins/registry";
import { PluginPanelIconGlyph } from "../../_modules/shell/plugin-icon";
import {
	PLUGIN_GROUP_ORDER,
	isPluginPinnable,
	pluginDisplayName,
	pluginGroup,
	pluginGroupLabel,
	pluginListLine,
	pluginNeedsAttention,
	pluginRailIcon,
	pluginStatusPresentation,
	pluginSurface,
	pluginSurfaceLabel,
	providesChannel,
	sortPluginsFixed,
	type PluginGroupId,
} from "./plugin-groups";
import { usePluginToggle } from "./use-plugin-toggle";

function PluginListRow({ plugin }: { readonly plugin: PluginRow }) {
	const toast = useToast();
	const { disconnected } = useConnection();
	const pinnedIds = usePinnedPlugins();
	const setEnabled = usePluginToggle(plugin);

	const enabled = plugin.enabled === 1;
	const displayName = pluginDisplayName(plugin);
	const status = pluginStatusPresentation(plugin);
	const pinnable = isPluginPinnable(plugin, hasPluginUi(plugin.id));
	const isPinned = pinnedIds.includes(plugin.id);
	const line = pluginListLine(plugin);

	const handleTogglePin = () => {
		const nextPinned = togglePinnedPlugin(plugin.id);
		toast.show({
			title: nextPinned
				? m.plugins_undo_pinned({ name: displayName })
				: m.plugins_undo_unpinned({ name: displayName }),
			undo: () => {
				togglePinnedPlugin(plugin.id);
			},
		});
	};

	const badgeNode = enabled ? (
		status !== null ? (
			<StatusBadge
				state={status.state}
				{...(status.label === undefined ? {} : { label: status.label })}
			/>
		) : null
	) : (
		<Tag>{m.plugins_tag_disabled()}</Tag>
	);

	return (
		<li className="flex min-h-16 items-start gap-3 px-4 py-3 transition-colors duration-120 hover:bg-hover sm:items-center sm:py-2.5">
			<span
				aria-hidden="true"
				className="grid size-9 shrink-0 place-items-center rounded-lg bg-sunk text-ink-soft"
			>
				<PluginPanelIconGlyph className="size-4.5" icon={pluginRailIcon(plugin.id)} />
			</span>
			<div className="flex min-w-0 flex-1 flex-col gap-1">
				<div className="flex min-w-0 items-center justify-between gap-2">
					<Link
						className="flex min-w-0 flex-1 flex-col gap-0.5 rounded-md focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
						params={{ pluginId: plugin.id }}
						to="/plugins/$pluginId"
					>
						<Tooltip content={displayName} side="top">
							<span className="truncate text-base font-medium text-ink">{displayName}</span>
						</Tooltip>
						{line ? (
							<span className="line-clamp-2 text-xs text-muted-foreground">{line}</span>
						) : null}
					</Link>
					<div className="flex shrink-0 items-center gap-2">
						{badgeNode !== null ? <span className="hidden sm:inline-flex">{badgeNode}</span> : null}
						{pinnable ? (
							<IconButton
								label={isPinned ? m.plugins_unpin() : m.plugins_pin()}
								icon={<Pin aria-hidden="true" />}
								pressed={isPinned}
								size="sm"
								onClick={handleTogglePin}
							/>
						) : (
							<span aria-hidden="true" className="size-8 shrink-0" />
						)}
						<Switch
							aria-label={`${m.plugins_enable()} ${displayName}`}
							checked={enabled}
							disabled={disconnected || setEnabled.isPending}
							loading={setEnabled.isPending}
							onCheckedChange={(next) => setEnabled.mutate({ enabled: next, pluginId: plugin.id })}
						/>
					</div>
				</div>
				{badgeNode !== null ? <div className="flex sm:hidden">{badgeNode}</div> : null}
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
	const toast = useToast();
	const { disconnected } = useConnection();
	const pluginsQuery = useQuery(orpc.admin.plugins.list.queryOptions());
	const [search, setSearch] = useState("");
	const [reloading, setReloading] = useState(false);

	const allPlugins = pluginsQuery.data ?? [];
	const attentionCount = useMemo(
		() => allPlugins.filter((plugin) => pluginNeedsAttention(plugin)).length,
		[allPlugins],
	);

	const grouped = useMemo(() => {
		const query = search.trim().toLowerCase();
		const groups = new Map<PluginGroupId, PluginRow[]>();
		for (const plugin of allPlugins) {
			if (channelsOnly && !providesChannel(plugin)) continue;
			if (surfaceFilter !== undefined && pluginSurface(plugin) !== surfaceFilter) continue;
			if (query.length > 0) {
				const name = pluginDisplayName(plugin).toLowerCase();
				const line = (pluginListLine(plugin) ?? "").toLowerCase();
				if (
					!plugin.id.toLowerCase().includes(query) &&
					!name.includes(query) &&
					!line.includes(query)
				) {
					continue;
				}
			}
			const group = pluginGroup(plugin);
			groups.set(group, [...(groups.get(group) ?? []), plugin]);
		}
		return PLUGIN_GROUP_ORDER.flatMap((group) => {
			const rows = groups.get(group);
			return rows === undefined ? [] : [{ group, rows: sortPluginsFixed(rows) }];
		});
	}, [allPlugins, channelsOnly, search, surfaceFilter]);

	const handleReload = async () => {
		if (reloading || disconnected) return;
		setReloading(true);
		try {
			const results = await Promise.allSettled(
				allPlugins.map((plugin) => client.admin.plugins.reload({ pluginId: plugin.id })),
			);
			const failed = results.find((result) => result.status === "rejected");
			await pluginsQuery.refetch();
			if (failed !== undefined && failed.status === "rejected") {
				toast.error(m.plugins_reload_failed(), { description: errorMessage(failed.reason) });
			} else {
				toast.success(m.plugins_reload_done());
			}
		} catch (error) {
			toast.error(m.plugins_reload_failed(), { description: errorMessage(error) });
		} finally {
			setReloading(false);
		}
	};

	const hasFilter = search.trim().length > 0 || surfaceFilter !== undefined || channelsOnly;
	const meta = pluginsQuery.isSuccess
		? [
				attentionCount > 0
					? m.plugins_list_count_with_attention({
							attention: attentionCount,
							count: allPlugins.length,
						})
					: m.plugins_list_count({ count: allPlugins.length }),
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
						id: "reload",
						label: m.plugins_reload(),
						icon: <RefreshCw aria-hidden="true" />,
						disabled: disconnected || reloading,
						loading: reloading,
						onSelect: () => {
							void handleReload();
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
						<EmptyState icon={<Puzzle aria-hidden="true" />} title={m.plugins_empty()} />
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
