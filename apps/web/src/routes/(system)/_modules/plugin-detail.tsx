"use client";

import { useMutation, useQueryClient } from "@tanstack/react-query";
import { Link, useNavigate } from "@tanstack/react-router";
import { ArrowLeft, RefreshCw } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { PluginUiModuleDefinition } from "@tsukaima/sdk/ui";
import {
	Alert,
	Button,
	PluginConfigForm,
	PluginPanelProvider,
	Skeleton,
	UiComponentRenderer,
} from "@tsukaima/sdk/ui";
import { EditorialGroup, EditorialSwitch, PreferenceRow } from "@tsukaima/ui";
import type { PluginUiDefinition } from "@tsukaima/sdk";
import type { PluginI18n } from "@tsukaima/sdk/i18n";
import type { PluginRow } from "@/lib/api";
import { client, orpc } from "@/lib/api";
import { errorMessage, useToast } from "@/lib/toast";
import { m } from "@/paraglide/messages";
import { getLocale } from "@/paraglide/runtime";
import { pluginUiLoader } from "@/plugins/registry";
import { Modal, ModalActions } from "@/routes/_modules/ui/modal";
import { pluginInitials, pluginKindLabel } from "./plugin-groups";
import {
	PanelHost,
	PluginCapabilitiesSection,
	PluginProblemsSection,
} from "./plugin-detail-sections";

type UiState =
	| { readonly state: "loading" }
	| { readonly state: "none" }
	| {
			readonly state: "ready";
			readonly definition: PluginUiModuleDefinition;
			readonly i18n: PluginI18n | null;
	  }
	| { readonly state: "error"; readonly error: string };

export function PluginDetail({ plugin }: { plugin: PluginRow }) {
	const toast = useToast();
	const queryClient = useQueryClient();
	const navigate = useNavigate();
	const loader = useMemo(() => pluginUiLoader(plugin.id), [plugin.id]);
	const [ui, setUi] = useState<UiState>(() =>
		loader === undefined ? { state: "none" } : { state: "loading" },
	);
	const [warningOpen, setWarningOpen] = useState(false);
	const [confirmed, setConfirmed] = useState(false);
	const trusted = plugin.kind !== "third-party";
	// Built-in and first-party panels open with the page; third-party UI waits for explicit consent.
	const [panelOpen, setPanelOpen] = useState(trusted);
	const needsWarning = !trusted && ui.state === "ready";

	useEffect(() => {
		setConfirmed(false);
		setWarningOpen(false);
		setPanelOpen(trusted);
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
	const updateConfig = useMutation(
		orpc.admin.plugins.updateConfig.mutationOptions({
			onError: (error) =>
				toast.error(m.toast_settings_save_failed(), { description: errorMessage(error) }),
			onSuccess: async () => {
				toast.success(m.toast_settings_saved());
				await queryClient.invalidateQueries({ queryKey: orpc.admin.plugins.key() });
			},
		}),
	);
	const toastRef = useRef(toast);
	toastRef.current = toast;
	const updateConfigRef = useRef(updateConfig);
	updateConfigRef.current = updateConfig;

	const refreshQuery = useCallback(async () => {
		try {
			await queryClient.invalidateQueries({ queryKey: orpc.admin.plugins.key() });
		} catch (error) {
			toastRef.current.error(m.plugins_status_refresh_failed(), {
				description: errorMessage(error),
			});
		}
	}, [queryClient]);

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
				setUi({ definition, i18n, state: "ready" });
			})
			.catch((error: unknown) => {
				if (cancelled) return;
				setUi({ error: errorMessage(error), state: "error" });
			});
		return () => {
			cancelled = true;
		};
	}, [loader]);

	const t = useMemo(() => (ui.state === "ready" && ui.i18n !== null ? ui.i18n : null), [ui]);
	const displayName =
		t !== null && ui.state === "ready" && ui.definition.displayName !== undefined
			? ui.definition.displayName((key) => t.t(key))
			: plugin.name;
	const showPanels = ui.state === "ready" && panelOpen && (!needsWarning || confirmed);
	const panelOwnsConfig =
		showPanels && ui.state === "ready" && ui.definition.panels.some((panel) => panel.rendersConfig);

	const openPanel = () => {
		if (needsWarning && !confirmed) {
			setWarningOpen(true);
			return;
		}
		setPanelOpen(true);
	};

	const locale = getLocale();
	const fallbackI18n = useMemo<PluginI18n>(
		() => ({
			formatDate: (value: Date | number | string) => String(value),
			formatNumber: (value: number) => String(value),
			locale,
			locales: [locale],
			t: (key: string) => key,
		}),
		[locale],
	);
	const saveConfig = useCallback(
		async (patch: Record<string, unknown>) => {
			await updateConfigRef.current.mutateAsync({ config: patch, pluginId: plugin.id });
		},
		[plugin.id],
	);
	const configApi = useMemo(
		() => ({
			save: saveConfig,
			saving: updateConfig.isPending,
			secretsSet: plugin.secretsSet,
			value: plugin.config,
		}),
		[plugin.config, plugin.secretsSet, saveConfig, updateConfig.isPending],
	);
	const notifyApi = useMemo(
		() => ({
			error: (message: string, detail?: string) =>
				toastRef.current.error(message, detail === undefined ? undefined : { description: detail }),
			info: (message: string, detail?: string) =>
				toastRef.current.info(message, detail === undefined ? undefined : { description: detail }),
			success: (message: string, detail?: string) =>
				toastRef.current.success(
					message,
					detail === undefined ? undefined : { description: detail },
				),
		}),
		[],
	);
	const rpcApi = useMemo(
		() => ({
			call: async <T,>(method: string, input?: unknown): Promise<T> =>
				(await client.admin.plugins.rpc({ input, method, pluginId: plugin.id })) as T,
		}),
		[plugin.id],
	);
	const i18nApi = t ?? fallbackI18n;
	const context = useMemo(
		() => ({
			config: configApi,
			i18n: i18nApi,
			notify: notifyApi,
			plugin,
			refresh: refreshQuery,
			rpc: rpcApi,
			status: plugin.status,
		}),
		[configApi, i18nApi, notifyApi, plugin, plugin.status, refreshQuery, rpcApi],
	);

	return (
		<div className="space-y-8">
			<Button
				className="-ml-2 md:hidden"
				leadingIcon={<ArrowLeft />}
				onClick={() => void navigate({ to: "/settings/plugins" })}
				size="sm"
				variant="ghost"
			>
				{m.plugins_back()}
			</Button>
			<nav aria-label={m.nav_plugins()} className="flex gap-2 text-[13px] text-muted-foreground">
				<Link className="hover:text-ink" to="/settings/plugins">
					{m.nav_plugins()}
				</Link>
				<span aria-hidden="true">/</span>
				<span className="font-mono text-ink">{plugin.id}</span>
			</nav>
			<header className="flex flex-wrap items-center gap-3.5">
				<span className="grid size-11 shrink-0 place-items-center rounded-[10px] bg-line2 font-mono text-sm text-ink-soft">
					{pluginInitials(plugin.name)}
				</span>
				<div className="min-w-48 flex-1">
					<h1 className="text-[22px] leading-tight font-semibold text-ink">{displayName}</h1>
					<span className="font-mono text-xs text-muted-foreground">
						{plugin.version} · {pluginKindLabel(plugin.kind)}
					</span>
				</div>
				<Button
					aria-label={m.plugins_refresh_status()}
					size="sm"
					variant="ghost"
					onClick={() => void refreshQuery()}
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

			{panelOwnsConfig ? null : (
				<EditorialGroup framed title={m.plugins_config_title()}>
					<div className="p-4">
						<PluginConfigForm
							labels={{
								configured: m.plugins_config_configured(),
								empty: m.plugins_config_empty(),
								save: m.settings_save(),
								unset: m.plugins_config_unset(),
								unsupported: m.plugins_config_unsupported(),
							}}
							onSave={async (patch) => {
								await updateConfig.mutateAsync({ config: patch, pluginId: plugin.id });
							}}
							saving={updateConfig.isPending}
							schema={plugin.configSchema}
							secretKeys={plugin.secretKeys}
							secretsSet={plugin.secretsSet}
							translate={t === null ? undefined : (key: string) => t.t(key)}
							value={plugin.config}
						/>
					</div>
				</EditorialGroup>
			)}

			<PluginCapabilitiesSection plugin={plugin} />

			{plugin.ui.length > 0 && ui.state !== "ready" ? (
				<EditorialGroup framed title={m.plugins_declarative_ui()}>
					<div className="space-y-3 p-4">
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

			{ui.state === "none" || ui.state === "error" ? null : (
				<EditorialGroup framed>
					<PreferenceRow label={m.plugins_control_panel()}>
						{ui.state === "loading" ? (
							<Skeleton className="h-8 w-16" />
						) : panelOpen ? (
							<Button size="sm" variant="secondary" onClick={() => setPanelOpen(false)}>
								{m.plugins_panel_close()}
							</Button>
						) : (
							<Button size="sm" variant="secondary" onClick={openPanel}>
								{m.plugins_open()}
							</Button>
						)}
					</PreferenceRow>
				</EditorialGroup>
			)}

			{showPanels && ui.state === "ready" ? (
				<PluginPanelProvider value={context}>
					<PanelHost key={plugin.id} plugin={plugin} ui={ui.definition} />
				</PluginPanelProvider>
			) : null}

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
							setPanelOpen(true);
							setWarningOpen(false);
						}}
					>
						{m.plugins_custom_ui_confirm()}
					</Button>
				</ModalActions>
			</Modal>
		</div>
	);
}
