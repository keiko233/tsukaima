"use client";

import { ChevronRight } from "lucide-react";
import { Suspense, Component, useState, type ReactNode } from "react";
import type { PluginUiModuleDefinition } from "@tsukaima/sdk/ui";
import {
	Alert,
	Button,
	EditorialTabs,
	EditorialTabsContent,
	EditorialTabsList,
	EditorialTabsTrigger,
	KeyValueList,
	Skeleton,
	StatGrid,
	statusText,
	usePluginPanel,
} from "@tsukaima/sdk/ui";
import { EditorialGroup } from "@tsukaima/ui";
import type { PluginI18n } from "@tsukaima/sdk/i18n";
import type { PluginRow } from "@/lib/api";
import { m } from "@/paraglide/messages";
import { getLocale } from "@/paraglide/runtime";
import { PluginPanelIconGlyph } from "../../_modules/shell/plugin-icon";
import { isStale, pluginProblem } from "./plugin-groups";

function statusMessage(plugin: PluginRow, i18n: PluginI18n | null): string | undefined {
	const status = plugin.status;
	if (status === null) return undefined;
	if (i18n !== null && status.code !== undefined) {
		const localized = statusText(i18n, status);
		if (localized !== undefined) return localized;
	}
	return status.summary;
}

function relativeTime(value: string): string {
	const date = new Date(value);
	const seconds = Math.round((date.getTime() - Date.now()) / 1000);
	const formatter = new Intl.RelativeTimeFormat(getLocale(), { numeric: "auto" });
	if (Math.abs(seconds) < 60) return formatter.format(seconds, "second");
	const minutes = Math.round(seconds / 60);
	if (Math.abs(minutes) < 60) return formatter.format(minutes, "minute");
	const hours = Math.round(minutes / 60);
	if (Math.abs(hours) < 24) return formatter.format(hours, "hour");
	return formatter.format(Math.round(hours / 24), "day");
}

/** Rendered only for warning/error/stale plugins; healthy plugins show no status. */
export function PluginProblemsSection({
	plugin,
	i18n = null,
}: {
	plugin: PluginRow;
	i18n?: PluginI18n | null;
}) {
	const problem = pluginProblem(plugin);
	const status = plugin.status;
	if (problem === null || status === null) return null;
	const message = statusMessage(plugin, i18n);
	const stale = isStale(status);
	const metrics = Object.entries(status.metrics ?? {}).map(([label, value]) => ({
		label,
		value: String(value),
	}));
	const details = Object.entries(status.details ?? {}).map(([label, value]) => ({
		label,
		value: value === null ? "—" : String(value),
	}));
	const progress = status.progress;
	return (
		<EditorialGroup framed title={m.plugins_tab_status()}>
			<div className="flex flex-col gap-4 py-3">
				<div className="flex flex-col gap-1">
					<p
						className={
							problem.tone === "amber" ? "text-[13px] text-warning" : "text-[13px] text-destructive"
						}
					>
						{problem.text}
					</p>
					{message ? <p className="text-[13px]">{message}</p> : null}
					{status.message ? (
						<p className="whitespace-pre-wrap text-xs text-muted-foreground">{status.message}</p>
					) : null}
					<p className="text-xs text-muted-foreground">
						{stale ? `${m.plugins_status_stale()} · ` : ""}
						{m.plugins_status_updated({ time: relativeTime(status.updatedAt) })}
					</p>
				</div>
				{progress ? (
					<div className="flex flex-col gap-1.5">
						<div className="flex justify-between text-xs text-muted-foreground">
							<span>{progress.label}</span>
							<span className="font-mono">
								{progress.total === undefined
									? progress.current
									: m.plugins_status_progress({
											current: progress.current,
											total: progress.total,
										})}
							</span>
						</div>
						<div
							role="progressbar"
							aria-valuemax={progress.total}
							aria-valuemin={0}
							aria-valuenow={progress.current}
							className="h-1.5 overflow-hidden rounded-full bg-line2"
						>
							<div
								className="h-full rounded-full bg-ink transition-[width] duration-300"
								style={{
									width: `${progress.total === undefined ? 0 : Math.min(100, (progress.current / progress.total) * 100)}%`,
								}}
							/>
						</div>
					</div>
				) : null}
				{metrics.length > 0 ? (
					<div className="flex flex-col gap-2">
						<div className="text-xs font-medium text-muted-foreground">
							{m.plugins_status_metrics()}
						</div>
						<StatGrid items={metrics} />
					</div>
				) : null}
				{details.length > 0 ? (
					<div className="flex flex-col gap-2">
						<div className="text-xs font-medium text-muted-foreground">
							{m.plugins_status_details()}
						</div>
						<KeyValueList items={details} />
					</div>
				) : null}
			</div>
		</EditorialGroup>
	);
}

function ChipRow({ label, items }: { label: string; items: readonly string[] }) {
	if (items.length === 0) return null;
	return (
		<div className="flex flex-wrap items-baseline gap-x-4 gap-y-1.5 border-t border-border py-3 first:border-t-0">
			<span className="w-24 shrink-0 text-[13px] text-ink">{label}</span>
			<span className="flex min-w-0 flex-1 flex-wrap gap-1.5">
				{items.map((item) => (
					<code
						key={item}
						className="rounded-md border border-border px-2 py-0.5 font-mono text-xs text-ink-soft"
					>
						{item}
					</code>
				))}
			</span>
		</div>
	);
}

/** Demoted into a collapsible disclosure so low-frequency metadata never crowds the workspace. */
export function PluginCapabilitiesSection({ plugin }: { plugin: PluginRow }) {
	const count =
		plugin.tools.length +
		plugin.rpcMethods.length +
		plugin.modelProviders.length +
		plugin.permissions.length;
	if (count === 0) return null;
	return (
		<details className="group flex flex-col gap-3 border-t border-border pt-4">
			<summary className="flex cursor-pointer list-none items-center gap-2 text-xs font-medium text-muted-foreground outline-none hover:text-ink focus-visible:text-ink">
				<ChevronRight
					aria-hidden="true"
					className="size-3.5 transition-transform group-open:rotate-90"
				/>
				<span>{m.plugins_capabilities_toggle()}</span>
				<span className="font-mono text-[11px] text-muted-foreground">({count})</span>
			</summary>
			<EditorialGroup framed>
					<ChipRow items={plugin.tools} label={m.plugins_facts_tools()} />
					<ChipRow items={plugin.rpcMethods} label={m.plugins_facts_rpc()} />
					<ChipRow items={plugin.modelProviders} label={m.plugins_facts_providers()} />
					<ChipRow items={plugin.permissions} label={m.plugins_facts_permissions()} />
				</EditorialGroup>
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
			<Alert tone="danger" title={m.plugins_panel_error()}>
				<div className="flex flex-col gap-2">
					<p className="font-mono text-[11px]">{this.state.error}</p>
					<Button size="sm" variant="secondary" onClick={() => this.setState({ error: null })}>
						{m.plugins_panel_retry()}
					</Button>
				</div>
			</Alert>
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
		<EditorialTabs value={panel.id} onValueChange={handleSelect}>
			<EditorialTabsList aria-label={plugin.name}>
				{ui.panels.map((candidate) => (
					<EditorialTabsTrigger
						key={candidate.id}
						value={candidate.id}
						icon={candidate.icon ? <PluginPanelIconGlyph icon={candidate.icon} /> : undefined}
					>
						{candidate.title((key) => i18n.t(key))}
					</EditorialTabsTrigger>
				))}
			</EditorialTabsList>
			{ui.panels.map((candidate) => (
				<EditorialTabsContent key={candidate.id} value={candidate.id}>
					{candidate.id === panel.id ? content : null}
				</EditorialTabsContent>
			))}
		</EditorialTabs>
	);
}
