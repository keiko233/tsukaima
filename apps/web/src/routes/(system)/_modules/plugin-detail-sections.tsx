"use client";

import { ChevronRight } from "lucide-react";
import { Component, Suspense, useState, type ReactNode } from "react";
import type { PluginUiModuleDefinition } from "@tsukaima/sdk/ui";
import {
	PluginConfigForm,
	Skeleton,
	Tabs,
	TabsContent,
	TabsList,
	TabsTrigger,
	usePluginPanel,
} from "@tsukaima/sdk/ui";
import {
	Banner,
	Button,
	Dialog,
	DialogContent,
	ErrorState,
	SettingsGroup,
	Tag,
} from "@tsukaima/ui";
import type { PluginRow } from "@/lib/api";
import { m } from "@/paraglide/messages";
import { PluginPanelIconGlyph } from "../../_modules/shell/plugin-icon";

function CapabilityRow({ label, items }: { readonly label: string; readonly items: readonly string[] }) {
	if (items.length === 0) return null;
	return (
		<div className="flex flex-wrap items-baseline gap-x-4 gap-y-1.5 border-t border-border px-4 py-3 first:border-t-0">
			<span className="w-24 shrink-0 text-sm text-ink">{label}</span>
			<span className="flex min-w-0 flex-1 flex-wrap gap-1.5">
				{items.map((item) => (
					<Tag key={item} mono>
						{item}
					</Tag>
				))}
			</span>
		</div>
	);
}

/** Kept for compatibility and unit tests: renders capabilities inside a collapsed disclosure. */
export function PluginCapabilitiesSection({ plugin }: { readonly plugin: PluginRow }) {
	const count =
		plugin.tools.length +
		plugin.rpcMethods.length +
		plugin.modelProviders.length +
		plugin.permissions.length;
	if (count === 0) return null;
	return (
		<details className="group flex flex-col gap-3 border-t border-border pt-4">
			<summary className="flex cursor-pointer list-none items-center gap-2 text-xs font-medium text-muted-foreground hover:text-ink focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring">
				<ChevronRight
					aria-hidden="true"
					className="size-3.5 transition-transform group-open:rotate-90"
				/>
				<span>{m.plugins_capabilities_toggle()}</span>
				<span className="font-mono text-xs text-muted-foreground">({count})</span>
			</summary>
			<SettingsGroup>
				<CapabilityRow items={plugin.tools} label={m.plugins_facts_tools()} />
				<CapabilityRow items={plugin.rpcMethods} label={m.plugins_facts_rpc()} />
				<CapabilityRow items={plugin.modelProviders} label={m.plugins_facts_providers()} />
				<CapabilityRow items={plugin.permissions} label={m.plugins_facts_permissions()} />
			</SettingsGroup>
		</details>
	);
}

export class PanelBoundary extends Component<
	{ readonly children: ReactNode; readonly pluginId: string },
	{ readonly error: string | null }
> {
	override state = { error: null as string | null };

	static getDerivedStateFromError(error: unknown) {
		return { error: error instanceof Error ? error.message : String(error) };
	}

	override render() {
		if (this.state.error === null) return this.props.children;
		return (
			<ErrorState
				variant="block"
				title={m.plugins_panel_error()}
				description={this.state.error}
				labels={{ retry: m.plugins_panel_retry() }}
				onRetry={() => this.setState({ error: null })}
			/>
		);
	}
}

export function PanelHost({
	activePanelId,
	hideTabs = false,
	onPanelChange,
	plugin,
	ui,
}: {
	readonly activePanelId?: string;
	readonly hideTabs?: boolean;
	readonly onPanelChange?: (panelId: string) => void;
	readonly plugin: PluginRow;
	readonly ui: PluginUiModuleDefinition;
}) {
	const [localActive, setLocalActive] = useState(ui.panels[0]?.id);
	const i18n = usePluginPanel().i18n;
	const effectiveActive = activePanelId ?? localActive;
	const panel = ui.panels.find((candidate) => candidate.id === effectiveActive) ?? ui.panels[0];
	if (panel === undefined) return null;
	const Panel = panel.component;

	const handleSelect = (nextId: string) => {
		setLocalActive(nextId);
		onPanelChange?.(nextId);
	};

	const content = (
		<PanelBoundary key={panel.id} pluginId={plugin.id}>
			<Suspense fallback={<Skeleton className="h-40 w-full" />}>
				<Panel />
			</Suspense>
		</PanelBoundary>
	);

	if (ui.panels.length === 1 || hideTabs) return content;

	return (
		<Tabs value={panel.id} onValueChange={handleSelect}>
			<TabsList aria-label={plugin.name}>
				{ui.panels.map((candidate) => (
					<TabsTrigger key={candidate.id} value={candidate.id}>
						{candidate.icon ? (
							<span aria-hidden="true" className="inline-flex shrink-0 items-center">
								<PluginPanelIconGlyph icon={candidate.icon} />
							</span>
						) : null}
						{candidate.title((key) => i18n.t(key))}
					</TabsTrigger>
				))}
			</TabsList>
			{ui.panels.map((candidate) => (
				<TabsContent key={candidate.id} value={candidate.id}>
					{candidate.id === panel.id ? content : null}
				</TabsContent>
			))}
		</Tabs>
	);
}

/** Declarative plugin configuration section with SaveBar and UnsavedChangesGuard. */
export function PluginConfigSection({
	disconnected,
	displayName,
	onSave,
	plugin,
	saving,
	translate,
}: {
	readonly disconnected: boolean;
	readonly displayName: string;
	readonly onSave: (patch: Record<string, unknown>) => Promise<void>;
	readonly plugin: PluginRow;
	readonly saving: boolean;
	readonly translate?: ((key: string) => string) | undefined;
}) {
	return (
		<SettingsGroup title={m.plugins_config_title()}>
			<div className="p-4">
				<PluginConfigForm
					disabled={disconnected}
					name={displayName}
					labels={{
						configured: m.plugins_config_configured(),
						configuredBadge: m.plugins_config_configured_badge(),
						discard: m.policy_reset_draft(),
						empty: m.plugins_config_empty(),
						save: m.settings_save(),
						unsaved: m.settings_unsaved_changes(),
						unset: m.plugins_config_unset(),
						unsupported: m.plugins_config_unsupported(),
					}}
					onSave={onSave}
					saving={saving}
					schema={plugin.configSchema}
					secretKeys={plugin.secretKeys}
					secretsSet={plugin.secretsSet}
					translate={translate}
					value={plugin.config}
				/>
			</div>
		</SettingsGroup>
	);
}

/** Warning dialog shown before loading a third-party plugin's custom browser UI (P-PL-03). */
export function PluginCustomUiWarningDialog({
	open,
	onOpenChange,
	onConfirm,
}: {
	readonly open: boolean;
	readonly onOpenChange: (open: boolean) => void;
	readonly onConfirm: () => void;
}) {
	return (
		<Dialog open={open} onOpenChange={onOpenChange}>
			<DialogContent
				title={m.plugins_custom_ui_warning_title()}
				description={m.plugins_custom_ui_notice()}
				footer={
					<>
						<Button variant="ghost" onClick={() => onOpenChange(false)}>
							{m.plugins_custom_ui_cancel()}
						</Button>
						<Button variant="primary" onClick={onConfirm}>
							{m.plugins_custom_ui_confirm()}
						</Button>
					</>
				}
			>
				<Banner tone="warning" variant="block" title={m.plugins_control_panel()}>
					{m.plugins_custom_ui_notice()}
				</Banner>
			</DialogContent>
		</Dialog>
	);
}
