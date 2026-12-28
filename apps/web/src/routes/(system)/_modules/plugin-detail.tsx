"use client";

import { useNavigate } from "@tanstack/react-router";
import { Pin, PowerOff, RefreshCw } from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import type { PluginUiDefinition } from "@tsukaima/sdk";
import type { PluginI18n } from "@tsukaima/sdk/i18n";
import type { PluginUiModuleDefinition, ResolvedPluginUi } from "@tsukaima/sdk/ui";
import {
	PluginPanelProvider,
	resolvePluginUi,
	UiComponentRenderer,
} from "@tsukaima/sdk/ui";
import {
	Banner, Button, EmptyState, ErrorState, PageHeader, SettingsGroup, Skeleton, StatusBadge, Switch, Tag,
	type PageHeaderAction,
} from "@tsukaima/ui";
import { cn } from "@tsukaima/ui/lib/utils";
import type { PluginRow } from "@/lib/api";
import { togglePinnedPlugin, usePinnedPlugins } from "@/lib/pinned-plugins";
import { errorMessage, useToast } from "@/lib/toast";
import { useConnection } from "@/lib/use-event-stream";
import { m } from "@/paraglide/messages";
import { getLocale } from "@/paraglide/runtime";
import { hasPluginUi, pluginUiLoader } from "@/plugins/registry";
import { useShellNavigation } from "@/routes/_modules/shell/admin-shell";
import { PluginAboutView } from "./plugin-about-view";
import { PanelHost, PluginConfigSection, PluginCustomUiWarningDialog } from "./plugin-detail-sections";
import { PluginDetailMobileTabs, PluginDetailSidebar } from "./plugin-detail-sidebar";
import {
	hasPluginConfigFields,
	isPluginPinnable,
	pluginDisplayName,
	pluginKindLabel,
	pluginStatusPresentation,
} from "./plugin-groups";
import { usePluginHostContext } from "./use-plugin-host-context";
import { usePluginToggle } from "./use-plugin-toggle";

type UiState =
	| { readonly state: "loading" }
	| { readonly state: "none" }
	| {
			readonly state: "ready";
			readonly definition: PluginUiModuleDefinition;
			readonly i18n: PluginI18n | null;
			readonly resolved: ResolvedPluginUi;
	  }
	| { readonly state: "error"; readonly error: string };

export function PluginDetail({
	activePanelId,
	onNavigate,
	onPanelChange,
	onSubViewChange,
	plugin,
	subView,
}: {
	readonly activePanelId?: string;
	readonly onNavigate?: (panelId: string, view?: string) => void;
	readonly onPanelChange?: (panelId: string) => void;
	readonly onSubViewChange?: (view: string | undefined) => void;
	readonly plugin: PluginRow;
	readonly subView?: string;
}) {
	const toast = useToast();
	const navigate = useNavigate();
	const { mobile } = useShellNavigation();
	const { disconnected } = useConnection();
	const pinnedIds = usePinnedPlugins();
	const loader = useMemo(() => pluginUiLoader(plugin.id), [plugin.id]);
	const [loadAttempt, setLoadAttempt] = useState(0);
	const [ui, setUi] = useState<UiState>(() =>
		loader === undefined ? { state: "none" } : { state: "loading" },
	);
	const [warningOpen, setWarningOpen] = useState(false);
	const [confirmed, setConfirmed] = useState(false);
	const trusted = plugin.kind !== "third-party";
	const needsWarning = !trusted && ui.state === "ready";

	useEffect(() => {
		setConfirmed(false);
		setWarningOpen(false);
	}, [plugin.id, trusted]);

	const setEnabled = usePluginToggle(plugin);

	useEffect(() => {
		if (loader === undefined) {
			setUi({ state: "none" });
			return;
		}
		let cancelled = false;
		setUi({ state: "loading" });
		void loader()
			.then((module) => {
				if (cancelled) return;
				const definition = (module as { readonly default: PluginUiModuleDefinition }).default;
				const i18n = definition.i18n === undefined ? null : definition.i18n.bind(getLocale());
				const resolved = resolvePluginUi(plugin.id, definition);
				setUi({ definition, i18n, resolved, state: "ready" });
			})
			.catch((error: unknown) => {
				if (cancelled) return;
				setUi({ error: errorMessage(error), state: "error" });
			});
		return () => {
			cancelled = true;
		};
	}, [loader, loadAttempt, plugin.id]);

	const t = useMemo(() => (ui.state === "ready" && ui.i18n !== null ? ui.i18n : null), [ui]);
	const translate = useCallback((key: string) => (t === null ? key : t.t(key)), [t]);
	const displayName = pluginDisplayName(plugin, t);
	const showPanels = ui.state === "ready" && (!needsWarning || confirmed);
	const hasSchemaFields = hasPluginConfigFields(plugin.configSchema);
	const panelOwnsConfig =
		!hasSchemaFields ||
		(showPanels &&
			ui.state === "ready" &&
			ui.definition.panels.some((panel) => panel.rendersConfig));
	const resolvedLayout = ui.state === "ready" ? ui.resolved.layout : "narrow";
	const pinnable = hasPluginUi(plugin.id) || (ui.state === "ready" ? ui.resolved.pinnable : isPluginPinnable(plugin));
	const isPinned = pinnedIds.includes(plugin.id);
	const enabled = plugin.enabled === 1;
	const status = pluginStatusPresentation(plugin);

	const pluginPanelIds = useMemo(
		() => (ui.state === "ready" ? ui.definition.panels.map((panel) => panel.id) : []),
		[ui],
	);
	const configViewId = pluginPanelIds.includes("config") ? "__config" : "config";
	const aboutViewId = pluginPanelIds.includes("about") ? "__about" : "about";
	const defaultViewId =
		ui.state === "ready" && showPanels && ui.definition.panels[0] !== undefined
			? ui.definition.panels[0].id
			: !panelOwnsConfig
				? configViewId
				: aboutViewId;
	const activeView = activePanelId ?? defaultViewId;
	const isAboutView = activeView === aboutViewId;
	const isConfigView = activeView === configViewId && !panelOwnsConfig;

	const navigationApi = useMemo(
		() => ({
			activePanelId: isAboutView
				? "__host_about__"
				: isConfigView
					? "__host_config__"
					: activePanelId,
			navigate: (panelId: string, view?: string) => {
				if (onNavigate !== undefined) {
					onNavigate(panelId, view);
					return;
				}
				onPanelChange?.(panelId);
				onSubViewChange?.(view);
			},
			setActivePanelId: (panelId: string) => onPanelChange?.(panelId),
			setSubView: (view: string | undefined) => onSubViewChange?.(view),
			subView,
		}),
		[activePanelId, isAboutView, isConfigView, onNavigate, onPanelChange, onSubViewChange, subView],
	);

	const { context, refresh, saveConfig, savingConfig } = usePluginHostContext({
		i18n: t,
		navigation: navigationApi,
		plugin,
	});

	const handleSelectView = useCallback(
		(panelId: string) => {
			if (onPanelChange !== undefined) {
				onPanelChange(panelId);
				return;
			}
			onNavigate?.(panelId);
		},
		[onNavigate, onPanelChange],
	);

	const handleTogglePin = useCallback(() => {
		const nextPinned = togglePinnedPlugin(plugin.id);
		toast.show({
			title: nextPinned
				? m.plugins_undo_pinned({ name: displayName })
				: m.plugins_undo_unpinned({ name: displayName }),
			undo: () => {
				togglePinnedPlugin(plugin.id);
			},
		});
	}, [displayName, plugin.id, toast]);

	const headerActions = useMemo<PageHeaderAction[]>(() => {
		const list: PageHeaderAction[] = [];
		if (pinnable) {
			list.push({
				id: "pin",
				label: isPinned ? m.plugins_unpin() : m.plugins_pin(),
				icon: <Pin aria-hidden="true" />,
				pressed: isPinned,
				overflow: true,
				onSelect: handleTogglePin,
			});
		}
		list.push({
			id: "refresh",
			label: m.plugins_refresh_status(),
			icon: <RefreshCw aria-hidden="true" />,
			disabled: disconnected,
			overflow: true,
			onSelect: () => {
				void refresh();
			},
		});
		return list;
	}, [disconnected, handleTogglePin, isPinned, pinnable, refresh]);

	const meta = [
		<span key="version" className="font-mono">
			{plugin.version}
		</span>,
		pluginKindLabel(plugin.kind),
		enabled ? (
			status !== null ? (
				<StatusBadge
					key="status"
					state={status.state}
					{...(status.label === undefined ? {} : { label: status.label })}
				/>
			) : null
		) : (
			<Tag key="disabled">{m.plugins_tag_disabled()}</Tag>
		),
	];

	const effectiveFullbleed =
		!isAboutView && !isConfigView && enabled && resolvedLayout === "fullbleed";
	const selfFramedSubView =
		!isAboutView &&
		!isConfigView &&
		enabled &&
		showPanels &&
		ui.state === "ready" &&
		ui.definition.selfFramedSubView?.(subView) === true;
	const selfFramed =
		selfFramedSubView ||
		(effectiveFullbleed &&
			showPanels &&
			trusted &&
			ui.state === "ready" &&
			ui.resolved.surface === "workbench" &&
			ui.resolved.sidebar.mode === "custom");
	const bodyMaxClass = effectiveFullbleed
		? "w-full max-w-none px-6 py-5 max-md:px-4"
		: isAboutView || isConfigView || resolvedLayout === "narrow"
			? "mx-auto w-full max-w-form px-6 py-5 max-md:px-4"
			: "mx-auto w-full max-w-wide px-6 py-5 max-md:px-4";

	const configForm = (
		<PluginConfigSection
			disconnected={disconnected}
			displayName={displayName}
			onSave={saveConfig}
			plugin={plugin}
			saving={savingConfig}
			translate={t === null ? undefined : translate}
		/>
	);

	return (
		<div className="flex min-h-0 flex-1 overflow-hidden bg-background">
			{mobile ? null : (
				<PluginDetailSidebar
					aboutViewId={aboutViewId}
					activeView={activeView}
					configViewId={configViewId}
					context={context}
					disconnected={disconnected}
					displayName={displayName}
					enabled={enabled}
					i18n={t}
					isPinned={isPinned}
					onRefresh={() => void refresh()}
					onToggleEnabled={(next) => setEnabled.mutate({ enabled: next, pluginId: plugin.id })}
					onTogglePin={handleTogglePin}
					panelOwnsConfig={panelOwnsConfig}
					pinnable={pinnable}
					plugin={plugin}
					resolved={ui.state === "ready" ? ui.resolved : null}
					showPanels={showPanels}
					showSelfFramedControls={selfFramed}
					toggling={setEnabled.isPending}
				/>
			)}

			<main className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">
				{selfFramed ? null : (
					<PageHeader
						title={displayName}
						meta={meta}
						actions={headerActions}
						extraInline
						{...(mobile
							? {
									back: {
										label: plugin.id === "sticker-meme" ? m.shell_nav_library() : m.shell_nav_plugins(),
										onBack: () => void navigate({ to: plugin.id === "sticker-meme" ? "/library" : "/plugins" }),
									},
								}
							: {})}
						extra={
							<label className="inline-flex items-center gap-2 text-sm text-ink-soft">
								<span className="max-md:sr-only">{m.plugins_enable()}</span>
								<Switch
									aria-label={`${m.plugins_enable()} ${displayName}`}
									checked={enabled}
									disabled={disconnected || setEnabled.isPending}
									loading={setEnabled.isPending}
									onCheckedChange={(next) => setEnabled.mutate({ enabled: next, pluginId: plugin.id })}
								/>
							</label>
						}
					/>
				)}

				{mobile && !selfFramed ? (
					<PluginDetailMobileTabs
						aboutViewId={aboutViewId}
						activeView={activeView}
						configViewId={configViewId}
						displayName={displayName}
						onSelectView={handleSelectView}
						panelOwnsConfig={panelOwnsConfig}
						panels={ui.state === "ready" ? ui.definition.panels : []}
						showPanels={showPanels && ui.state === "ready"}
						translate={translate}
					/>
				) : null}

				{selfFramed && ui.state === "ready" ? (
					<div className="flex min-h-0 flex-1 flex-col overflow-hidden">
						<PluginPanelProvider value={context}>
							<PanelHost
								activePanelId={activeView}
								hideTabs
								key={plugin.id}
								onPanelChange={handleSelectView}
								plugin={plugin}
								ui={ui.definition}
							/>
						</PluginPanelProvider>
					</div>
				) : (
				<div className="min-h-0 flex-1 overflow-y-auto">
					<div className={cn("flex flex-col gap-6", bodyMaxClass)}>
						{isAboutView ? (
							<PluginAboutView i18n={t} plugin={plugin} />
						) : isConfigView ? (
							configForm
						) : !enabled ? (
							<EmptyState
								icon={<PowerOff aria-hidden="true" />}
								title={m.plugins_disabled_title()}
								description={m.plugins_disabled_description()}
								action={
									<Button
										variant="primary"
										disabled={disconnected || setEnabled.isPending}
										loading={setEnabled.isPending}
										onClick={() => setEnabled.mutate({ enabled: true, pluginId: plugin.id })}
									>
										{m.plugins_enable()}
									</Button>
								}
							/>
						) : ui.state === "loading" ? (
							<Skeleton variant="form" count={4} />
						) : ui.state === "error" ? (
							<ErrorState
								variant="block"
								title={m.plugins_panel_error()}
								description={ui.error}
								labels={{ retry: m.plugins_panel_retry() }}
								onRetry={() => setLoadAttempt((count) => count + 1)}
							/>
						) : needsWarning && !confirmed ? (
							<Banner
								tone="warning"
								variant="block"
								title={m.plugins_custom_ui_warning_title()}
								action={
									<Button size="sm" variant="secondary" onClick={() => setWarningOpen(true)}>
										{m.plugins_open()}
									</Button>
								}
							>
								{m.plugins_custom_ui_notice()}
							</Banner>
						) : showPanels && ui.state === "ready" ? (
							<PluginPanelProvider value={context}>
								<PanelHost
									activePanelId={activeView}
									hideTabs
									key={plugin.id}
									onPanelChange={handleSelectView}
									plugin={plugin}
									ui={ui.definition}
								/>
							</PluginPanelProvider>
						) : plugin.ui.length > 0 ? (
							<SettingsGroup title={m.plugins_declarative_ui()}>
								<div className="flex flex-col gap-3 p-4">
									{plugin.ui.map((definition) => (
										<UiComponentRenderer
											definition={definition as PluginUiDefinition}
											grantedPermissions={plugin.permissions}
											key={definition.id}
											pluginId={plugin.id}
											t={t === null ? undefined : translate}
										/>
									))}
								</div>
							</SettingsGroup>
						) : (
							configForm
						)}
					</div>
				</div>
				)}
			</main>

				<PluginCustomUiWarningDialog
				open={warningOpen}
				onOpenChange={setWarningOpen}
				onConfirm={() => {
					setConfirmed(true);
					setWarningOpen(false);
				}}
			/>
		</div>
	);
}
