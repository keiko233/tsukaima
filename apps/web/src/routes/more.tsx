"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { createFileRoute, Link, Navigate, redirect, useNavigate } from "@tanstack/react-router";
import {
	Blocks,
	ChevronRight,
	Images,
	LogOut,
	ScrollText,
	Search,
	Settings,
	SunMoon,
	Users,
} from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import type { PluginI18n } from "@tsukaima/sdk/i18n";
import { statusText, type PluginUiModuleDefinition } from "@tsukaima/sdk/ui";
import {
	Button,
	ListRow,
	ListRowIconTile,
	PageHeader,
	SegmentedControl,
	useUnsavedGuard,
} from "@tsukaima/ui";
import { orpc, type PluginRow } from "@/lib/api";
import { authClient, authSessionQueryKey } from "@/lib/auth";
import { usePinnedPlugins } from "@/lib/pinned-plugins";
import {
	applyThemePreference,
	getThemePreference,
	subscribeTheme,
	type ThemePreference,
} from "@/lib/theme";
import { errorMessage, useToast } from "@/lib/toast";
import { m } from "@/paraglide/messages";
import { getLocale } from "@/paraglide/runtime";
import { pluginUiLoader } from "@/plugins/registry";
import { pluginRailIcon } from "./(system)/_modules/plugin-groups";
import { useMediaQuery } from "./_modules/hooks/use-media-query";
import { PluginPanelIconGlyph } from "./_modules/shell/plugin-icon";
import { useShellActions } from "./_modules/shell/shell-navigation";

export const Route = createFileRoute("/more")({
	beforeLoad: () => {
		if (
			typeof window !== "undefined" &&
			typeof window.matchMedia === "function" &&
			window.matchMedia("(min-width: 768px)").matches
		) {
			throw redirect({ replace: true, to: "/" });
		}
	},
	component: MorePage,
});

function MorePage() {
	const desktop = useMediaQuery("(min-width: 768px)");
	const navigate = useNavigate();
	const queryClient = useQueryClient();
	const guard = useUnsavedGuard();
	const toast = useToast();
	const { openPalette, toggleLogs } = useShellActions();
	const [theme, setTheme] = useState<ThemePreference>(getThemePreference);
	const pinnedIds = usePinnedPlugins();

	useEffect(() => subscribeTheme(() => setTheme(getThemePreference())), []);

	const requestsQuery = useQuery(
		orpc.admin.requests.list.queryOptions({ input: { status: "pending" } }),
	);
	const pluginsQuery = useQuery(orpc.admin.plugins.list.queryOptions());

	const pendingRequests = requestsQuery.isError ? 0 : (requestsQuery.data?.length ?? 0);
	const pluginsAttention = useMemo(() => {
		if (pluginsQuery.isError) return 0;
		return (pluginsQuery.data ?? []).filter(
			(plugin) =>
				plugin.enabled === 1 &&
				(plugin.status?.level === "warning" || plugin.status?.level === "error"),
		).length;
	}, [pluginsQuery.data, pluginsQuery.isError]);

	const pinnedPlugins = useMemo(() => {
		if (pluginsQuery.isError || pluginsQuery.isPending) return [];
		const list = pluginsQuery.data ?? [];
		return pinnedIds
			.map((id) => list.find((plugin) => plugin.id === id && plugin.enabled === 1))
			.filter((plugin): plugin is NonNullable<typeof plugin> => plugin !== undefined);
	}, [pinnedIds, pluginsQuery.data, pluginsQuery.isError, pluginsQuery.isPending]);

	const locale = getLocale();
	const [pluginI18n, setPluginI18n] = useState<Readonly<Record<string, PluginI18n | null>>>({});
	const loadedPluginIdsRef = useRef<Set<string>>(new Set());

	useEffect(() => {
		const missing = pinnedPlugins.filter((plugin) => !loadedPluginIdsRef.current.has(plugin.id));
		if (missing.length === 0) return;
		for (const plugin of missing) loadedPluginIdsRef.current.add(plugin.id);
		void Promise.all(
			missing.map(async (plugin) => {
				const loader = pluginUiLoader(plugin.id);
				if (loader === undefined) return [plugin.id, null] as const;
				try {
					const mod = await loader();
					const definition = (mod as { readonly default: PluginUiModuleDefinition }).default;
					const i18n = definition.i18n === undefined ? null : definition.i18n.bind(locale);
					return [plugin.id, i18n] as const;
				} catch {
					return [plugin.id, null] as const;
				}
			}),
		).then((entries) => {
			setPluginI18n((current) => {
				const next = { ...current };
				for (const [id, i18n] of entries) next[id] = i18n;
				return next;
			});
		});
	}, [locale, pinnedPlugins]);

	const resolvePluginSubtitle = (plugin: PluginRow): string | undefined => {
		const status = plugin.status;
		if (status === null) return undefined;
		if (status.code === undefined) return status.summary;
		const i18n = pluginI18n[plugin.id];
		if (!i18n) return undefined;
		const value = i18n.t(status.code);
		return value !== status.code ? statusText(i18n, status) : undefined;
	};

	const signOut = useMutation({
		mutationFn: async () => {
			const { error } = await authClient.signOut();
			if (error !== null) throw error;
		},
		onError: (error) =>
			toast.error(m.shell_palette_action_failed(), { description: errorMessage(error) }),
		onSuccess: async () => {
			await Promise.all([
				queryClient.invalidateQueries({ queryKey: authSessionQueryKey }),
				queryClient.invalidateQueries({ queryKey: orpc.auth.status.queryKey() }),
			]);
			void navigate({ replace: true, to: "/login" });
		},
	});

	if (desktop) {
		return <Navigate replace to="/" />;
	}

	const changeTheme = (next: ThemePreference) => {
		setTheme(next);
		applyThemePreference(next);
	};

	return (
		<div className="flex h-full min-h-0 flex-col bg-background">
			<PageHeader title={m.shell_more_title()} list />
			<div className="min-h-0 flex-1 overflow-y-auto">
				<div className="border-b border-border px-4 py-3">
					<Button
						variant="secondary"
						size="lg"
						fullWidth
						leadingIcon={<Search aria-hidden="true" />}
						onClick={openPalette}
						className="justify-start border-input font-normal text-muted-foreground"
					>
						{m.shell_search()}
					</Button>
				</div>

				<ul className="flex flex-col">
					<ListRow
						variant="page"
						leading={<ListRowIconTile icon={<Images />} />}
						title={m.shell_nav_library()}
						description={m.shell_more_library_subtitle()}
						status={<ChevronRight aria-hidden="true" className="size-4 text-muted-foreground" />}
						render={<Link to="/library/memories" />}
					/>
					<ListRow
						variant="page"
						leading={<ListRowIconTile icon={<Users />} />}
						title={m.shell_nav_contacts()}
						{...(pendingRequests > 0
							? { description: m.shell_more_contacts_subtitle({ count: pendingRequests }) }
							: {})}
						status={<ChevronRight aria-hidden="true" className="size-4 text-muted-foreground" />}
						render={<Link to="/contacts" />}
					/>
					{pinnedPlugins.map((plugin) => {
						const label =
							plugin.id === "device-control" ? m.shell_plugin_devices_label() : plugin.name;
						const summary = resolvePluginSubtitle(plugin);
						return (
							<ListRow
								key={plugin.id}
								variant="page"
								leading={
									<ListRowIconTile
										icon={<PluginPanelIconGlyph className="size-4" icon={pluginRailIcon(plugin.id)} />}
									/>
								}
								title={label}
								{...(summary ? { description: summary } : {})}
								status={
									<ChevronRight aria-hidden="true" className="size-4 text-muted-foreground" />
								}
								render={<Link to="/plugins/$pluginId" params={{ pluginId: plugin.id }} />}
							/>
						);
					})}
					<ListRow
						variant="page"
						leading={<ListRowIconTile icon={<Blocks />} />}
						title={m.shell_nav_plugins()}
						{...(pluginsAttention > 0
							? { description: m.shell_more_plugins_subtitle({ count: pluginsAttention }) }
							: {})}
						status={<ChevronRight aria-hidden="true" className="size-4 text-muted-foreground" />}
						render={<Link to="/plugins" />}
					/>
					<ListRow
						variant="page"
						leading={<ListRowIconTile icon={<Settings />} />}
						title={m.shell_nav_settings()}
						description={m.shell_more_settings_subtitle()}
						status={<ChevronRight aria-hidden="true" className="size-4 text-muted-foreground" />}
						render={<Link to="/settings/models" />}
					/>
				</ul>

				<div aria-hidden="true" className="h-2 border-b border-border bg-sunk" />

				<ul className="flex flex-col">
					<ListRow
						variant="page"
						leading={<ListRowIconTile icon={<ScrollText />} />}
						title={m.shell_more_logs()}
						status={<ChevronRight aria-hidden="true" className="size-4 text-muted-foreground" />}
						render={
							<Button
								variant="ghost"
								className="justify-start rounded-none border-0 font-normal"
								onClick={toggleLogs}
							/>
						}
					/>
					<ListRow
						variant="page"
						leading={<ListRowIconTile icon={<SunMoon />} />}
						title={m.shell_more_appearance()}
						actions={
							<SegmentedControl<ThemePreference>
								size="sm"
								aria-label={m.shell_more_appearance()}
								value={theme}
								onValueChange={changeTheme}
								options={[
									{ value: "system", label: m.shell_more_appearance_system() },
									{ value: "light", label: m.shell_more_appearance_light() },
									{ value: "dark", label: m.shell_more_appearance_dark() },
								]}
							/>
						}
					/>
					<ListRow
						variant="page"
						leading={<ListRowIconTile icon={<LogOut />} />}
						title={m.shell_more_sign_out()}
						status={<ChevronRight aria-hidden="true" className="size-4 text-muted-foreground" />}
						render={
							<Button
								variant="ghost"
								className="justify-start rounded-none border-0 font-normal"
								disabled={signOut.isPending}
								onClick={() => guard.run(() => signOut.mutate())}
							/>
						}
					/>
				</ul>
			</div>
		</div>
	);
}
