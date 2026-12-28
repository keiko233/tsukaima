"use client";

import { useQuery } from "@tanstack/react-query";
import { createFileRoute, Link, useNavigate } from "@tanstack/react-router";
import { Smile, Upload } from "lucide-react";
import { Component, Suspense, useCallback, useEffect, useMemo, useState, type ReactNode } from "react";
import type { PluginI18n } from "@tsukaima/sdk/i18n";
import {
	Button,
	EmptyState,
	ErrorState,
	PageHeader,
	PluginPanelProvider,
	Tabs,
	TabsContent,
	TabsList,
	TabsTrigger,
	type PluginUiModuleDefinition,
} from "@tsukaima/sdk/ui";
import { Skeleton, useUnsavedGuard } from "@tsukaima/ui";
import { client, orpc, type PluginRow } from "@/lib/api";
import { errorMessage } from "@/lib/toast";
import { useConnection } from "@/lib/use-event-stream";
import { m } from "@/paraglide/messages";
import { getLocale } from "@/paraglide/runtime";
import { pluginUiLoader } from "@/plugins/registry";
import { usePluginHostContext } from "../(system)/_modules/use-plugin-host-context";
import { useMediaQuery } from "../_modules/hooks/use-media-query";

interface StickersSearch {
	readonly panel?: string;
	readonly view?: string;
}

const STICKER_PLUGIN_ID = "sticker-meme";
const STICKER_CHANGED_EVENT = "tsukaima:sticker-meme-changed";

class StickerPanelBoundary extends Component<
	{ readonly children: ReactNode; readonly errorTitle: string; readonly retryLabel: string },
	{ readonly error: string | null }
> {
	override state = { error: null as string | null };

	static getDerivedStateFromError(error: unknown) {
		return { error: error instanceof Error ? error.message : String(error) };
	}

	override render() {
		if (this.state.error === null) return this.props.children;
		return (
			<div className="p-6">
				<ErrorState
					variant="block"
					title={this.props.errorTitle}
					description={this.state.error}
					labels={{ retry: this.props.retryLabel }}
					onRetry={() => this.setState({ error: null })}
				/>
			</div>
		);
	}
}

function StickerWorkbenchHost({
	plugin,
	search,
}: {
	readonly plugin: PluginRow;
	readonly search: StickersSearch;
}) {
	const navigate = useNavigate();
	const compact = useMediaQuery("(max-width: 767px)");
	const { disconnected } = useConnection();
	const unsavedGuard = useUnsavedGuard();
	const loader = useMemo(() => pluginUiLoader(STICKER_PLUGIN_ID), []);
	const [uiState, setUiState] = useState<
		| { readonly status: "loading" }
		| { readonly status: "error"; readonly error: string }
		| {
				readonly status: "ready";
				readonly definition: PluginUiModuleDefinition;
				readonly i18n: PluginI18n | null;
		  }
	>({ status: "loading" });

	useEffect(() => {
		if (loader === undefined) {
			setUiState({ status: "error", error: m.library_stickers_error_title() });
			return;
		}
		let cancelled = false;
		setUiState({ status: "loading" });
		void loader()
			.then((mod) => {
				if (cancelled) return;
				const definition = (mod as { readonly default: PluginUiModuleDefinition }).default;
				const i18n = definition.i18n === undefined ? null : definition.i18n.bind(getLocale());
				setUiState({ status: "ready", definition, i18n });
			})
			.catch((error: unknown) => {
				if (cancelled) return;
				setUiState({ status: "error", error: errorMessage(error) });
			});
		return () => {
			cancelled = true;
		};
	}, [loader]);

	const summaryQuery = useQuery({
		queryKey: ["library", "stickers", "summary"],
		queryFn: async () => {
			const [packsResult, statsResult] = await Promise.all([
				client.admin.plugins.rpc({
					method: "sticker-meme.packs.list",
					pluginId: STICKER_PLUGIN_ID,
				}) as Promise<{ readonly packs?: readonly { readonly itemCount?: number }[] }>,
				client.admin.plugins.rpc({
					method: "sticker-meme.stats",
					pluginId: STICKER_PLUGIN_ID,
				}) as Promise<{
					readonly pending?: number;
					readonly sends?: number;
					readonly usage?: number;
					readonly usageByPack?: readonly { readonly sends?: number }[];
				}>,
			]);
			const packs = packsResult.packs ?? [];
			const itemTotal = packs.reduce((sum, pack) => sum + (pack.itemCount ?? 0), 0);
			const uses =
				typeof statsResult.usage === "number"
					? statsResult.usage
					: statsResult.usageByPack
						? statsResult.usageByPack.reduce((sum, entry) => sum + (entry.sends ?? 0), 0)
						: (statsResult.sends ?? 0);
			return {
				items: itemTotal,
				packs: packs.length,
				pending: statsResult.pending ?? 0,
				uses,
			};
		},
	});

	const refetchSummary = summaryQuery.refetch;
	useEffect(() => {
		const onChanged = () => {
			void refetchSummary();
		};
		window.addEventListener(STICKER_CHANGED_EVENT, onChanged);
		return () => window.removeEventListener(STICKER_CHANGED_EVENT, onChanged);
	}, [refetchSummary]);

	const activePanelId = search.panel ?? "library";

	const handleNavigate = useCallback(
		(panelId: string, view?: string) => {
			unsavedGuard.run(() => {
				void navigate({
					replace: true,
					search: {
						panel: panelId,
						...(view === undefined || view.length === 0 ? {} : { view }),
					},
					to: "/library/stickers",
				});
			});
		},
		[navigate, unsavedGuard],
	);

	const navigationApi = useMemo(
		() => ({
			activePanelId,
			navigate: handleNavigate,
			setActivePanelId: (panelId: string) => handleNavigate(panelId, undefined),
			setSubView: (view: string | undefined) => handleNavigate(activePanelId, view),
			subView: search.view,
		}),
		[activePanelId, handleNavigate, search.view],
	);

	const i18n = uiState.status === "ready" ? uiState.i18n : null;
	const { context } = usePluginHostContext({ i18n, navigation: navigationApi, plugin });

	if (uiState.status === "loading") {
		return (
			<div className="flex h-full min-h-0 flex-1 flex-col bg-background">
				<PageHeader
					title={m.library_sidebar_stickers()}
					{...(compact
						? {
								back: {
									label: m.library_title(),
									onBack: () => void navigate({ to: "/library" }),
								},
							}
						: {})}
				/>
				<div className="p-6">
					<Skeleton variant="tiles" count={8} />
				</div>
			</div>
		);
	}

	if (uiState.status === "error") {
		return (
			<div className="flex h-full min-h-0 flex-1 flex-col bg-background">
				<PageHeader
					title={m.library_sidebar_stickers()}
					{...(compact
						? {
								back: {
									label: m.library_title(),
									onBack: () => void navigate({ to: "/library" }),
								},
							}
						: {})}
				/>
				<div className="p-6">
					<ErrorState
						variant="block"
						title={m.library_stickers_error_title()}
						description={uiState.error}
						onRetry={() => window.location.reload()}
					/>
				</div>
			</div>
		);
	}

	const t = (key: string, params?: Record<string, string>) =>
		uiState.i18n ? uiState.i18n.t(key, params) : key;
	const summary = summaryQuery.data;
	const headerMeta = summary
		? t(
				"header_meta_parts",
				{
					packs:
						summary.packs === 1
							? t("header_pack_one")
							: t("header_pack_other", { count: String(summary.packs) }),
					items:
						summary.items === 1
							? t("header_item_one")
							: t("header_item_other", { count: String(summary.items) }),
					uses:
						summary.uses === 1
							? t("header_use_one")
							: t("header_use_other", { count: String(summary.uses) }),
				},
			)
		: undefined;
	const panels = uiState.definition.panels;
	const currentPanel = panels.find((panel) => panel.id === activePanelId) ?? panels[0];

	return (
		<PluginPanelProvider value={context}>
			<div className="flex h-full min-h-0 flex-1 flex-col bg-background">
				<PageHeader
					title={t("header_title")}
					{...(headerMeta !== undefined ? { meta: [headerMeta] } : {})}
					{...(compact
						? {
								back: {
									label: m.library_title(),
									onBack: () => void navigate({ to: "/library" }),
								},
							}
						: {})}
					actions={[
						{
							id: "import",
							label: t("tab_import"),
							icon: <Upload aria-hidden="true" />,
							primary: true,
							disabled: disconnected,
							onSelect: () => handleNavigate("import"),
						},
					]}
				/>

				<Tabs
					value={currentPanel?.id ?? "library"}
					onValueChange={(nextId) => handleNavigate(nextId)}
					className="flex min-h-0 flex-1 flex-col"
				>
					<div className="shrink-0 border-b border-border px-4 sm:px-6">
						<TabsList aria-label={t("header_title")} className="border-b-0">
							{panels.map((panel) => {
								const label =
									panel.id === "candidates"
										? t("tab_review")
										: panel.id === "import"
											? t("tab_import")
											: panel.title((key) => t(key));
								const count =
									panel.id === "candidates" && summary && summary.pending > 0
										? summary.pending
										: undefined;
								return (
									<TabsTrigger key={panel.id} value={panel.id} count={count}>
										{label}
									</TabsTrigger>
								);
							})}
						</TabsList>
					</div>

					{panels.map((panel) => {
						const Panel = panel.component;
						const active = currentPanel?.id === panel.id;
						return (
							<TabsContent
								key={panel.id}
								value={panel.id}
								className={
									active
										? "mt-0 flex min-h-0 flex-1 flex-col overflow-y-auto pt-0"
										: "mt-0 hidden"
								}
							>
								{active ? (
									<StickerPanelBoundary
										key={panel.id}
										errorTitle={m.library_stickers_error_title()}
										retryLabel={t("retry")}
									>
										<Suspense
											fallback={
												<div className="p-6">
													<Skeleton variant="tiles" count={6} />
												</div>
											}
										>
											<Panel />
										</Suspense>
									</StickerPanelBoundary>
								) : null}
							</TabsContent>
						);
					})}
				</Tabs>
			</div>
		</PluginPanelProvider>
	);
}

function LibraryStickersRoute() {
	const search = Route.useSearch();
	const navigate = useNavigate();
	const compact = useMediaQuery("(max-width: 767px)");
	const pluginsQuery = useQuery(orpc.admin.plugins.list.queryOptions());

	if (pluginsQuery.isPending) {
		return (
			<div className="flex h-full min-h-0 flex-1 flex-col bg-background">
				<PageHeader title={m.library_sidebar_stickers()} />
				<div className="p-6">
					<Skeleton variant="tiles" count={8} />
				</div>
			</div>
		);
	}

	if (pluginsQuery.isError) {
		return (
			<div className="flex h-full min-h-0 flex-1 flex-col bg-background">
				<PageHeader title={m.library_sidebar_stickers()} />
				<div className="p-6">
					<ErrorState
						variant="block"
						title={m.library_stickers_error_title()}
						description={errorMessage(pluginsQuery.error)}
						onRetry={() => void pluginsQuery.refetch()}
					/>
				</div>
			</div>
		);
	}

	const plugin = pluginsQuery.data?.find((candidate) => candidate.id === STICKER_PLUGIN_ID);
	if (!plugin || plugin.enabled !== 1) {
		return (
			<div className="flex h-full min-h-0 flex-1 flex-col bg-background">
				<PageHeader
					title={m.library_sidebar_stickers()}
					{...(compact
						? {
								back: {
									label: m.library_title(),
									onBack: () => void navigate({ to: "/library" }),
								},
							}
						: {})}
				/>
				<div className="flex flex-1 items-center justify-center p-6">
					<EmptyState
						icon={<Smile aria-hidden="true" />}
						title={m.library_stickers_disabled_title()}
						description={m.library_stickers_disabled_body()}
						action={
							<Button variant="secondary" render={<Link to="/plugins" />}>
								{m.library_stickers_open_plugins()}
							</Button>
						}
					/>
				</div>
			</div>
		);
	}

	return <StickerWorkbenchHost plugin={plugin} search={search} />;
}

export const Route = createFileRoute("/(library)/library/stickers")({
	component: LibraryStickersRoute,
	validateSearch: (search: Record<string, unknown>): StickersSearch => ({
		...(typeof search.panel === "string" && search.panel.length > 0 ? { panel: search.panel } : {}),
		...(typeof search.view === "string" && search.view.length > 0 ? { view: search.view } : {}),
	}),
});
