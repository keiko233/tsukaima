"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { Search } from "lucide-react";
import { useMemo, useState } from "react";
import { EditorialGroup, EditorialSwitch } from "@tsukaima/ui";
import { Input } from "@tsukaima/ui/components/motion/input";
import { cn } from "@tsukaima/ui/lib/utils";
import { Skeleton } from "@tsukaima/sdk/ui";
import { orpc, type PluginRow } from "@/lib/api";
import { errorMessage, useToast } from "@/lib/toast";
import { m } from "@/paraglide/messages";
import { SystemPage } from "./page-header";
import {
	PLUGIN_GROUP_ORDER,
	pluginGroup,
	pluginGroupLabel,
	pluginInitials,
	pluginKindLabel,
	pluginProblem,
	providesChannel,
	type PluginGroupId,
} from "./plugin-groups";

export function PluginRowItem({ plugin }: { plugin: PluginRow }) {
	const toast = useToast();
	const queryClient = useQueryClient();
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
	return (
		<div className="flex min-h-[56px] flex-wrap items-center gap-4 border-t border-border px-4 py-3 first:border-t-0">
			<span className="grid size-8 shrink-0 place-items-center rounded-lg bg-line2 font-mono text-[11px] text-ink-soft">
				{pluginInitials(plugin.name)}
			</span>
			<Link
				className="min-w-40 flex-1 outline-none focus-visible:underline"
				params={{ pluginId: plugin.id }}
				to="/settings/plugins/$pluginId"
			>
				<span className="block truncate text-[13px] font-medium text-ink">{plugin.name}</span>
				<span className="block truncate font-mono text-xs text-muted-foreground">
					{plugin.version}
					{plugin.kind === "builtin" ? "" : ` · ${pluginKindLabel(plugin.kind)}`}
				</span>
			</Link>
			{problem === null ? null : (
				<span className={cn("text-xs", problem.tone === "amber" ? "text-amber" : "text-terra")}>
					{problem.text}
				</span>
			)}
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
	title,
}: {
	channelsOnly?: boolean;
	title: string;
}) {
	const pluginsQuery = useQuery(orpc.admin.plugins.list.queryOptions());
	const [search, setSearch] = useState("");
	const grouped = useMemo(() => {
		const query = search.trim().toLowerCase();
		const groups = new Map<PluginGroupId, PluginRow[]>();
		for (const plugin of pluginsQuery.data ?? []) {
			if (channelsOnly && !providesChannel(plugin)) continue;
			if (
				query.length > 0 &&
				!plugin.id.toLowerCase().includes(query) &&
				!plugin.name.toLowerCase().includes(query)
			) {
				continue;
			}
			const group = pluginGroup(plugin);
			groups.set(group, [...(groups.get(group) ?? []), plugin]);
		}
		return PLUGIN_GROUP_ORDER.flatMap((group) => {
			const rows = groups.get(group);
			return rows === undefined ? [] : [{ group, rows }];
		});
	}, [channelsOnly, pluginsQuery.data, search]);

	return (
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
				<div className="space-y-2">
					<Skeleton className="h-14 w-full" />
					<Skeleton className="h-14 w-full" />
				</div>
			) : pluginsQuery.isError ? (
				<p className="text-sm text-terra">{pluginsQuery.error.message}</p>
			) : grouped.length === 0 ? (
				<p className="py-8 text-center text-[13px] text-muted-foreground">
					{search.length === 0 ? m.plugins_empty() : m.plugins_no_matches()}
				</p>
			) : (
				<div className="space-y-8">
					{grouped.map(({ group, rows }) => (
						<EditorialGroup framed key={group} title={pluginGroupLabel(group)}>
							{rows.map((plugin) => (
								<PluginRowItem key={plugin.id} plugin={plugin} />
							))}
						</EditorialGroup>
					))}
				</div>
			)}
		</SystemPage>
	);
}
