"use client";

import type { PluginI18n } from "@tsukaima/sdk/i18n";
import { statusText } from "@tsukaima/sdk/ui";
import {
	KeyValue,
	Meter,
	SettingsGroup,
	StatusBadge,
	Tag,
} from "@tsukaima/ui";
import type { PluginRow } from "@/lib/api";
import { m } from "@/paraglide/messages";
import { getLocale } from "@/paraglide/runtime";
import { pluginCatalogText, resolvePluginMetricLabel } from "@/plugins/catalog";
import {
	isStale,
	pluginKindLabel,
	pluginListLine,
	pluginRunModeLabel,
	pluginStatusPresentation,
} from "./plugin-groups";

function statusMessage(plugin: PluginRow, i18n: PluginI18n | null): string | undefined {
	const status = plugin.status;
	if (status === null) return undefined;
	if (plugin.kind !== "third-party") {
		if (i18n !== null && status.code !== undefined) {
			const localized = statusText(i18n, status);
			if (localized !== undefined && localized !== status.code) return localized;
		}
		return pluginListLine(plugin, i18n);
	}
	if (i18n !== null && status.code !== undefined) {
		const localized = statusText(i18n, status);
		if (localized !== undefined) return localized;
	}
	return status.summary;
}

function formatAboutValue(
	plugin: PluginRow,
	key: string,
	value: unknown,
	i18n: PluginI18n | null,
): string {
	if (value === null || value === undefined) return "—";
	if (typeof value === "boolean") return value ? m.plugins_bool_on() : m.plugins_bool_off();
	if (typeof value === "string") {
		if (value.trim().length === 0) return m.plugins_value_unconfigured();
		if (key === "mode" && plugin.id !== "onebot-napcat") {
			const modeLabel = pluginCatalogText(plugin.id, `mode_${value}`, undefined, i18n);
			if (modeLabel !== undefined) return modeLabel;
		}
		if (key === "autoReplyMode") {
			const modeLabel = pluginCatalogText(plugin.id, `auto_mode_${value}_short`, undefined, i18n);
			if (modeLabel !== undefined) return modeLabel;
		}
		if (key === "mode" && plugin.id === "onebot-napcat") {
			const modeLabel = pluginCatalogText(plugin.id, `config_mode_${value}`, undefined, i18n);
			if (modeLabel !== undefined) return modeLabel;
		}
		return value;
	}
	return String(value);
}

function relativeTime(value: string): string {
	const date = new Date(value);
	if (Number.isNaN(date.getTime())) return value;
	const seconds = Math.round((date.getTime() - Date.now()) / 1000);
	const formatter = new Intl.RelativeTimeFormat(getLocale(), { numeric: "auto" });
	if (Math.abs(seconds) < 60) return formatter.format(seconds, "second");
	const minutes = Math.round(seconds / 60);
	if (Math.abs(minutes) < 60) return formatter.format(minutes, "minute");
	const hours = Math.round(minutes / 60);
	if (Math.abs(hours) < 24) return formatter.format(hours, "hour");
	return formatter.format(Math.round(hours / 24), "day");
}

function CapabilityTagsRow({
	items,
	label,
}: {
	readonly items: readonly string[];
	readonly label: string;
}) {
	if (items.length === 0) return null;
	return (
		<div className="flex flex-col gap-2 border-b border-border px-4 py-3 last:border-b-0 sm:flex-row sm:items-baseline sm:gap-4">
			<span className="w-32 shrink-0 text-sm font-medium text-ink">{label}</span>
			<div className="flex min-w-0 flex-1 flex-wrap gap-1.5">
				{items.map((item) => (
					<Tag key={item} mono>
						{item}
					</Tag>
				))}
			</div>
		</div>
	);
}

/**
 * About view for a plugin page (P-PL-02, P-PL-23): localized status, metrics, details,
 * facts, capabilities (tools, RPC methods, model providers, permissions), and lifecycle state.
 */
export function PluginAboutView({
	i18n = null,
	plugin,
}: {
	readonly i18n?: PluginI18n | null;
	readonly plugin: PluginRow;
}) {
	const status = plugin.status;
	const badge = pluginStatusPresentation(plugin);
	const message = statusMessage(plugin, i18n);
	const stale = isStale(status);
	const metrics = Object.entries(status?.metrics ?? {}).map(([key, value], index) => {
		const localizedLabel = resolvePluginMetricLabel(plugin, key, i18n);
		return {
			id: `metric-${index}-${key}`,
			label:
				localizedLabel !== undefined ? (
					localizedLabel
				) : (
					<span className="font-mono">{key}</span>
				),
			value: formatAboutValue(plugin, key, value, i18n),
		};
	});
	const details = Object.entries(status?.details ?? {}).map(([key, value], index) => {
		const localizedLabel = resolvePluginMetricLabel(plugin, key, i18n);
		return {
			id: `detail-${index}-${key}`,
			label:
				localizedLabel !== undefined ? (
					localizedLabel
				) : (
					<span className="font-mono">{key}</span>
				),
			value: formatAboutValue(plugin, key, value, i18n),
		};
	});
	const facts = [
		{ id: "id", label: "ID", value: plugin.id, mono: true },
		{ id: "kind", label: m.plugins_kind(), value: pluginKindLabel(plugin.kind) },
		{ id: "run-mode", label: m.plugins_run_mode(), value: pluginRunModeLabel(plugin.runMode) },
		{ id: "api-version", label: m.plugins_api_version(), value: plugin.apiVersion, mono: true },
	];

	const hasCapabilities =
		plugin.tools.length > 0 ||
		plugin.rpcMethods.length > 0 ||
		plugin.modelProviders.length > 0 ||
		plugin.permissions.length > 0;

	const lifecycle = plugin.lifecycle;
	const showLifecycle =
		lifecycle !== undefined &&
		(lifecycle.failureCount > 0 ||
			lifecycle.quarantinedAt !== null ||
			lifecycle.quarantineReason !== null);

	return (
		<div className="flex flex-col gap-6">
			<SettingsGroup title={m.plugins_tab_status()}>
				<div className="flex flex-col gap-4 p-4">
					{status === null ? (
						<p className="text-sm text-muted-foreground">{m.plugins_about_no_status()}</p>
					) : (
						<>
							<div className="flex flex-wrap items-center gap-2">
								{plugin.enabled === 1 ? (
									badge !== null ? (
										<StatusBadge
											state={badge.state}
											{...(badge.label === undefined ? {} : { label: badge.label })}
										/>
									) : null
								) : (
									<Tag>{m.plugins_tag_disabled()}</Tag>
								)}
								<span className="text-xs text-muted-foreground">
									{stale ? `${m.plugins_status_stale()} · ` : ""}
									{m.plugins_status_updated({ time: relativeTime(status.updatedAt) })}
								</span>
							</div>
							{message ? <p className="text-base text-ink">{message}</p> : null}
							{status.message && plugin.kind === "third-party" ? (
								<p className="whitespace-pre-wrap wrap-anywhere text-sm text-muted-foreground">
									{status.message}
								</p>
							) : null}
							{status.progress ? (
								<div className="flex flex-col gap-1.5">
									<div className="flex items-center justify-between gap-2 text-xs text-muted-foreground">
										<span>{status.progress.label ?? m.plugins_tab_status()}</span>
										<span className="tabular-nums">
											{status.progress.total === undefined
												? status.progress.current
												: m.plugins_status_progress({
														current: status.progress.current,
														total: status.progress.total,
													})}
										</span>
									</div>
									<Meter
										kind="progress"
										label={status.progress.label ?? m.plugins_tab_status()}
										{...(status.progress.total === undefined
											? {}
											: { max: status.progress.total, value: status.progress.current })}
									/>
								</div>
							) : null}
						</>
					)}
					{metrics.length > 0 ? (
						<div className="flex flex-col gap-1 border-t border-border pt-3">
							<p className="text-xs font-medium text-muted-foreground">
								{m.plugins_status_metrics()}
							</p>
							<KeyValue items={metrics} />
						</div>
					) : null}
					{details.length > 0 ? (
						<div className="flex flex-col gap-1 border-t border-border pt-3">
							<p className="text-xs font-medium text-muted-foreground">
								{m.plugins_status_details()}
							</p>
							<KeyValue items={details} />
						</div>
					) : null}
				</div>
			</SettingsGroup>

			<SettingsGroup title={m.plugins_about_details()}>
				<div className="p-4">
					<KeyValue items={facts} />
				</div>
			</SettingsGroup>

			{showLifecycle && lifecycle !== undefined ? (
				<SettingsGroup title={m.plugins_quarantined()}>
					<div className="p-4">
						<KeyValue
							items={[
								{
									id: "failures",
									label: m.plugins_lifecycle_failures(),
									value: String(lifecycle.failureCount),
									mono: true,
								},
								...(lifecycle.quarantinedAt !== null
									? [
											{
												id: "quarantined-at",
												label: m.plugins_quarantined_at(),
												value: relativeTime(lifecycle.quarantinedAt),
											},
										]
									: []),
								...(lifecycle.quarantineReason !== null
									? [
											{
												id: "quarantine-reason",
												label: m.plugins_quarantine_reason(),
												value: lifecycle.quarantineReason,
											},
										]
									: []),
								{
									id: "retain-data",
									label: m.plugins_retain_data(),
									value: lifecycle.retainData ? m.plugins_yes() : m.plugins_no(),
								},
							]}
						/>
					</div>
				</SettingsGroup>
			) : null}

			{hasCapabilities ? (
				<SettingsGroup title={m.plugins_capabilities_toggle()}>
					<CapabilityTagsRow items={plugin.tools} label={m.plugins_facts_tools()} />
					<CapabilityTagsRow items={plugin.rpcMethods} label={m.plugins_facts_rpc()} />
					<CapabilityTagsRow items={plugin.modelProviders} label={m.plugins_facts_providers()} />
					<CapabilityTagsRow items={plugin.permissions} label={m.plugins_facts_permissions()} />
				</SettingsGroup>
			) : null}
		</div>
	);
}
