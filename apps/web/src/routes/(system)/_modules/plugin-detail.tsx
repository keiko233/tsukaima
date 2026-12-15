"use client";

import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import { ArrowLeft, Pin, RefreshCw } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import type { PluginUiModuleDefinition, ResolvedPluginUi } from "@tsukaima/sdk/ui";
import {
	Alert,
	Button,
	PluginConfigForm,
	PluginPanelProvider,
	resolvePluginUi,
	Skeleton,
	UiComponentRenderer,
} from "@tsukaima/sdk/ui";
import { EditorialGroup, EditorialSwitch, PreferenceRow } from "@tsukaima/ui";
import { cn } from "@tsukaima/ui/lib/utils";
import type { PluginUiDefinition } from "@tsukaima/sdk";
import type { PluginI18n } from "@tsukaima/sdk/i18n";
import type { PluginRow } from "@/lib/api";
import { orpc } from "@/lib/api";
import { togglePinnedPlugin, usePinnedPlugins } from "@/lib/pinned-plugins";
import { errorMessage, useToast } from "@/lib/toast";
import { m } from "@/paraglide/messages";
import { getLocale } from "@/paraglide/runtime";
import { pluginUiLoader } from "@/plugins/registry";
import { useShellNavigation } from "@/routes/_modules/shell/admin-shell";
import { PluginPanelIconGlyph } from "@/routes/_modules/shell/plugin-icon";
import { Modal, ModalActions } from "@/routes/_modules/ui/modal";
import { isPluginPinnable, pluginKindLabel, pluginRailIcon } from "./plugin-groups";
import {
	PanelHost,
	PluginCapabilitiesSection,
	PluginProblemsSection,
} from "./plugin-detail-sections";
import { usePluginHostContext } from "./use-plugin-host-context";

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
	const queryClient = useQueryClient();
	const { mobile, showSidebar } = useShellNavigation();
	const pinnedIds = usePinnedPlugins();
	const loader = useMemo(() => pluginUiLoader(plugin.id), [plugin.id]);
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
	}, [loader, plugin.id]);

	const t = useMemo(() => (ui.state === "ready" && ui.i18n !== null ? ui.i18n : null), [ui]);
	const displayName =
		t !== null && ui.state === "ready" && ui.definition.displayName !== undefined
			? ui.definition.displayName((key) => t.t(key))
			: plugin.name;
	const showPanels = ui.state === "ready" && (!needsWarning || confirmed);
	const panelOwnsConfig =
		showPanels && ui.state === "ready" && ui.definition.panels.some((panel) => panel.rendersConfig);
	const resolvedLayout = ui.state === "ready" ? ui.resolved.layout : "narrow";
	const hasSidebar =
		showPanels && ui.state === "ready" && trusted && ui.resolved.sidebar.mode !== "none";
	const sidebarOwnsPanels = hasSidebar && ui.state === "ready" && ui.definition.panels.length > 1;
	const compactWorkbenchHeader =
		hasSidebar && !mobile && ui.state === "ready" && ui.resolved.surface === "workbench";
	const pinnable = ui.state === "ready" ? ui.resolved.pinnable : isPluginPinnable(plugin);
	const isPinned = pinnedIds.includes(plugin.id);

	const navigationApi = useMemo(
		() => ({
			activePanelId,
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
		[activePanelId, onNavigate, onPanelChange, onSubViewChange, subView],
	);

	const { context, refresh, saveConfig, savingConfig } = usePluginHostContext({
		i18n: t,
		navigation: navigationApi,
		plugin,
	});

	const containerClass =
		resolvedLayout === "fullbleed"
			? "w-full max-w-none px-4 pt-4 pb-12 sm:px-6"
			: resolvedLayout === "wide"
				? "mx-auto w-full max-w-6xl px-4 pt-5 pb-16 sm:px-8 md:pt-6"
				: "mx-auto w-full max-w-[760px] px-4 pt-6 pb-16 sm:px-8 md:pt-10";

	return (
		<div className="min-h-0 flex-1 overflow-y-auto">
			<div className={cn("flex flex-col gap-6", containerClass)}>
				{mobile ? (
					<Button
						className="-ml-2"
						leadingIcon={<ArrowLeft />}
						onClick={showSidebar}
						size="sm"
						variant="ghost"
					>
						{m.plugins_back()}
					</Button>
				) : null}

				<header
					className={cn(
						"flex flex-wrap items-center gap-3 border-b border-border",
						compactWorkbenchHeader ? "pb-3" : "pb-4",
					)}
				>
					{compactWorkbenchHeader ? null : (
						<span className="grid size-10 shrink-0 place-items-center rounded-[10px] bg-line2 text-ink-soft">
							<PluginPanelIconGlyph
								className="size-4"
								icon={ui.state === "ready" ? ui.resolved.icon : pluginRailIcon(plugin.id)}
							/>
						</span>
					)}
					<div className="min-w-48 flex-1">
						{compactWorkbenchHeader ? null : (
							<nav
								aria-label={m.nav_plugins()}
								className="flex items-center gap-1.5 text-[11.5px] text-muted-foreground"
							>
								<Link className="hover:text-ink" to="/plugins">
									{m.nav_plugins()}
								</Link>
								<span aria-hidden="true">/</span>
								<span className="font-mono">{plugin.id}</span>
							</nav>
						)}
						<div className="flex flex-wrap items-baseline gap-2.5">
							<h1
								className={cn(
									"leading-tight font-semibold text-ink",
									compactWorkbenchHeader ? "text-[17px]" : "text-[20px]",
								)}
							>
								{displayName}
							</h1>
							<span className="font-mono text-xs text-muted-foreground">
								{plugin.version} · {pluginKindLabel(plugin.kind)}
							</span>
						</div>
					</div>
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
					<Button
						aria-label={m.plugins_refresh_status()}
						size="sm"
						variant="ghost"
						onClick={() => void refresh()}
					>
						<RefreshCw className="size-3.5" />
					</Button>
					<EditorialSwitch
						aria-label={`${m.plugins_enable()} ${plugin.name}`}
						checked={plugin.enabled === 1}
						disabled={setEnabled.isPending}
						onCheckedChange={(enabled) => setEnabled.mutate({ enabled, pluginId: plugin.id })}
					/>
				</header>

				<PluginProblemsSection i18n={t} plugin={plugin} />

				{ui.state === "error" ? (
					<Alert tone="danger" title={m.plugins_panel_error()}>
						{ui.error}
					</Alert>
				) : null}

				{ui.state === "loading" ? <Skeleton className="h-40 w-full" /> : null}

				{needsWarning && !confirmed ? (
					<EditorialGroup framed>
						<PreferenceRow label={m.plugins_control_panel()}>
							<Button size="sm" variant="secondary" onClick={() => setWarningOpen(true)}>
								{m.plugins_open()}
							</Button>
						</PreferenceRow>
					</EditorialGroup>
				) : null}

				{showPanels && ui.state === "ready" ? (
					<PluginPanelProvider value={context}>
						<PanelHost
							activePanelId={activePanelId}
							hideTabs={sidebarOwnsPanels && !mobile}
							key={plugin.id}
							onPanelChange={onPanelChange}
							plugin={plugin}
							ui={ui.definition}
						/>
					</PluginPanelProvider>
				) : null}

				{panelOwnsConfig ? null : (
					<EditorialGroup framed title={m.plugins_config_title()}>
						<div className="py-3">
							<PluginConfigForm
								labels={{
									configured: m.plugins_config_configured(),
									discard: m.policy_reset_draft(),
									empty: m.plugins_config_empty(),
									save: m.settings_save(),
									unsaved: m.settings_unsaved_changes(),
									unset: m.plugins_config_unset(),
									unsupported: m.plugins_config_unsupported(),
								}}
								onSave={saveConfig}
								saving={savingConfig}
								schema={plugin.configSchema}
								secretKeys={plugin.secretKeys}
								secretsSet={plugin.secretsSet}
								translate={t === null ? undefined : (key: string) => t.t(key)}
								value={plugin.config}
							/>
						</div>
					</EditorialGroup>
				)}

				{plugin.ui.length > 0 && ui.state !== "ready" ? (
					<EditorialGroup framed title={m.plugins_declarative_ui()}>
						<div className="flex flex-col gap-3 py-3">
							{plugin.ui.map((definition) => (
								<UiComponentRenderer
									definition={definition as PluginUiDefinition}
									grantedPermissions={plugin.permissions}
									key={definition.id}
									pluginId={plugin.id}
									t={t === null ? undefined : (key) => t.t(key)}
								/>
							))}
						</div>
					</EditorialGroup>
				) : null}

				<PluginCapabilitiesSection plugin={plugin} />

				<Modal
					description={m.plugins_custom_ui_notice()}
					onOpenChange={setWarningOpen}
					open={warningOpen}
					title={m.plugins_custom_ui_warning_title()}
				>
					<Alert tone="warning">{m.plugins_custom_ui_notice()}</Alert>
					<ModalActions>
						<Button variant="ghost" onClick={() => setWarningOpen(false)}>
							{m.plugins_custom_ui_cancel()}
						</Button>
						<Button
							onClick={() => {
								setConfirmed(true);
								setWarningOpen(false);
							}}
						>
							{m.plugins_custom_ui_confirm()}
						</Button>
					</ModalActions>
				</Modal>
			</div>
		</div>
	);
}
