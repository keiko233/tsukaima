import type { PluginI18n } from "@tsukaima/sdk/i18n";
import type { PluginPanelIcon, PluginUiSurface } from "@tsukaima/sdk/ui";
import type { PluginRow, PluginStatusSnapshot } from "@/lib/api";
import type { StatusPresentation } from "@/lib/status";
import { m } from "@/paraglide/messages";
import {
	pluginCatalogText,
	resolvePluginDisplayName,
	resolvePluginSummary,
} from "@/plugins/catalog";

/** Fixed P-PL-20 groups in render order. Empty groups are omitted. */
export type PluginGroupId = "channels" | "abilities" | "media";

export const PLUGIN_GROUP_ORDER: readonly PluginGroupId[] = ["channels", "abilities", "media"];

export const PLUGIN_SURFACE_ORDER: readonly PluginUiSurface[] = [
	"workbench",
	"channel",
	"extension",
];

/** Exact P-PL-19 table order for first-party rows inside every group. */
export const FIRST_PARTY_PLUGIN_ORDER: readonly string[] = [
	"onebot-napcat",
	"device-control",
	"mcp",
	"acp",
	"skills",
	"proactive-scheduler",
	"history",
	"memory",
	"image-generation",
	"video-generation",
	"speech-generation",
	"sticker-meme",
	"media-understanding",
];

const FIRST_PARTY_RANK = new Map(FIRST_PARTY_PLUGIN_ORDER.map((id, index) => [id, index]));

const MEDIA_PLUGIN_IDS = new Set([
	"image-generation",
	"video-generation",
	"speech-generation",
	"sticker-meme",
	"media-understanding",
]);

const WORKBENCH_PLUGIN_IDS = new Set([
	"acp",
	"device-control",
	"mcp",
	"speech-generation",
	"sticker-meme",
]);

const PANEL_PLUGIN_IDS = new Set([
	"onebot-napcat",
	"device-control",
	"mcp",
	"acp",
	"skills",
	"proactive-scheduler",
	"memory",
	"image-generation",
	"video-generation",
	"speech-generation",
	"sticker-meme",
	"media-understanding",
]);

/** P-PL-21: one glyph per plugin across list, rail, and sidebar. */
const BUILTIN_PLUGIN_ICONS: Record<string, PluginPanelIcon> = {
	acp: "square-terminal",
	"device-control": "monitor-smartphone",
	history: "history",
	"image-generation": "image",
	mcp: "server",
	"media-understanding": "scan-eye",
	memory: "brain",
	"onebot-napcat": "message-circle",
	"proactive-scheduler": "bell-ring",
	skills: "book-open",
	"speech-generation": "audio-lines",
	"sticker-meme": "smile",
	"video-generation": "film",
};

export function pluginGroupLabel(group: PluginGroupId): string {
	switch (group) {
		case "channels":
			return m.plugins_group_channels();
		case "abilities":
			return m.plugins_group_abilities();
		case "media":
			return m.plugins_group_media();
	}
}

export function pluginSurfaceLabel(surface: PluginUiSurface): string {
	switch (surface) {
		case "workbench":
			return m.plugins_surface_workbench();
		case "channel":
			return m.plugins_surface_channel();
		case "extension":
			return m.plugins_surface_extension();
	}
}

export function providesChannel(plugin: PluginRow): boolean {
	return plugin.permissions.some(
		(permission) => permission === "channel.manage" || permission === "channel.interact",
	);
}

/** Classifies a plugin into its WebUI navigation surface tier before lazy UI bundles load. */
export function pluginSurface(plugin: PluginRow): PluginUiSurface {
	if (providesChannel(plugin)) return "channel";
	if (WORKBENCH_PLUGIN_IDS.has(plugin.id)) return "workbench";
	return "extension";
}

/**
 * P-PL-21: every plugin with a panel can be pinned to the rail.
 * Pass `hasPanel` when the caller has already consulted `hasPluginUi(plugin.id)`.
 */
export function hasPluginConfigFields(schema: unknown): boolean {
	if (typeof schema !== "object" || schema === null) return false;
	const props = (schema as { readonly properties?: unknown }).properties;
	return typeof props === "object" && props !== null && Object.keys(props).length > 0;
}

export function isPluginPinnable(plugin: PluginRow, hasPanel?: boolean): boolean {
	if (hasPanel !== undefined) return hasPanel;
	return PANEL_PLUGIN_IDS.has(plugin.id) || plugin.ui.length > 0;
}

export function pluginRailIcon(pluginId: string): PluginPanelIcon {
	return BUILTIN_PLUGIN_ICONS[pluginId] ?? "puzzle";
}

/** P-PL-19 single display name for list, header, sidebar, rail, tooltips, toasts, and search. */
export function pluginDisplayName(
	plugin: Pick<PluginRow, "id" | "name"> & { readonly kind?: PluginRow["kind"] },
	bound?: PluginI18n | null,
): string {
	return resolvePluginDisplayName(plugin, bound);
}

/** P-PL-19 one-line summary for a plugin, or `undefined` for third-party plugins. */
export function pluginSummary(
	plugin: Pick<PluginRow, "id"> & { readonly kind?: PluginRow["kind"] },
	bound?: PluginI18n | null,
): string | undefined {
	return resolvePluginSummary(plugin, bound);
}

/** P-PL-20: fixed manifest-derived grouping independent of runtime state. */
export function pluginGroup(plugin: PluginRow): PluginGroupId {
	if (providesChannel(plugin)) return "channels";
	if (MEDIA_PLUGIN_IDS.has(plugin.id)) return "media";
	return "abilities";
}

export function pluginKindLabel(kind: PluginRow["kind"]): string {
	switch (kind) {
		case "builtin":
			return m.plugins_kind_builtin();
		case "first-party":
			return m.plugins_kind_first_party();
		case "third-party":
			return m.plugins_kind_third_party();
	}
}

export function pluginRunModeLabel(runMode: string): string {
	if (runMode === "host") return m.plugins_run_mode_host();
	if (runMode === "isolated" || runMode === "worker" || runMode === "subprocess") {
		return m.plugins_run_mode_isolated();
	}
	return runMode;
}

export function pluginInitials(name: string): string {
	const parts = name.split(/[^A-Za-z0-9]+/).filter((part) => part.length > 0);
	const [first, second] = parts;
	if (first === undefined) return name.slice(0, 2).toUpperCase();
	if (second === undefined) return first.slice(0, 2).toUpperCase();
	return `${first.charAt(0)}${second.charAt(0)}`.toUpperCase();
}

export function isStale(status: PluginStatusSnapshot | null): boolean {
	if (status?.staleAfterMs === undefined) return false;
	return Date.now() - new Date(status.updatedAt).getTime() > status.staleAfterMs;
}

function metricNumber(status: PluginStatusSnapshot | null, key: string): number {
	const raw = status?.metrics?.[key];
	return typeof raw === "number" && Number.isFinite(raw) ? raw : 0;
}

function joinWithClause(
	summary: string | undefined,
	clause: string | undefined,
): string | undefined {
	if (summary === undefined || summary.length === 0) return clause;
	if (clause === undefined || clause.length === 0) return summary;
	const sep = /^[\p{Script=Han}]/u.test(summary) ? "，" : " · ";
	return `${summary}${sep}${clause}`;
}

/**
 * P-PL-22: Maps `status.code` (plus `metrics`) to the list/header badge presentation.
 * Plugin status never reads "结果不确定" / "Unknown outcome".
 */
export function pluginStatusPresentation(plugin: PluginRow): StatusPresentation | null {
	if (plugin.enabled !== 1) return null;
	const status = plugin.status;
	if (status === null) return null;
	if (isStale(status)) {
		return { state: "unknown", label: m.plugins_status_stale() };
	}

	const code = status.code;
	// Working state for active video generation jobs (video `active` > 0).
	if (plugin.id === "video-generation" && code === "status_ready") {
		const active = metricNumber(status, "active");
		if (active > 0) {
			return { state: "run", label: m.plugins_badge_generating({ count: active }) };
		}
	}

	switch (code) {
		case "status_unconfigured":
		case "no_servers":
		case "no_paths":
			return { state: "wait", label: m.plugins_badge_needs_setup() };
		case "status_no_models":
		case "no_modalities":
			return { state: "wait", label: m.plugins_badge_needs_model() };
		case "auth_required":
			return { state: "wait", label: m.plugins_badge_signin_needed() };
		case "disabled":
		case "status_disabled":
			return plugin.id === "proactive-scheduler"
				? null
				: { state: "off", label: m.plugins_badge_off() };
		case "candidates_pending":
			return {
				state: "wait",
				label: m.plugins_badge_review({ count: metricNumber(status, "pending") }),
			};
		case "status_connected":
			if (plugin.id === "device-control") {
				const nodes = metricNumber(status, "nodes");
				return nodes > 0
					? { state: "on", label: m.plugins_badge_online({ count: nodes }) }
					: { state: "off", label: m.plugins_badge_no_device_online() };
			}
			return { state: "on", label: m.plugins_badge_connected() };
		case "status_listening":
		case "status_gateway_idle":
			return { state: "off", label: m.plugins_badge_no_device_online() };
		case "status_disconnected":
			return {
				state: status.level === "error" ? "bad" : "wait",
				label: m.plugins_badge_disconnected(),
			};
		case "diagnostics":
			return { state: "wait", label: m.plugins_status_warning() };
		case "degraded":
		case "startup_failed":
		case "host_requirements_missing":
		case "setup_failed":
			return { state: "bad", label: m.plugins_badge_failed() };
		case "ready":
		case "status_ready":
		case "status_configured":
			return plugin.id === "acp" ? { state: "on", label: m.plugins_badge_ready() } : null;
		default:
			if (status.level === "error") return { state: "bad", label: m.plugins_badge_failed() };
			if (status.level === "warning") return { state: "wait", label: m.plugins_status_warning() };
			if (status.level === "ok") {
				return plugin.id === "acp" ? { state: "on", label: m.plugins_badge_ready() } : null;
			}
			return null;
	}
}

/**
 * P-PL-22: Localized list line for a plugin row.
 * Never shows plugin ids, endpoints, file paths, versions, or English summaries for first-party plugins.
 */
export function pluginListLine(plugin: PluginRow, bound?: PluginI18n | null): string | undefined {
	const summary = pluginSummary(plugin, bound);
	if (plugin.enabled !== 1) return summary;
	const status = plugin.status;
	if (status === null) return summary;

	const code = status.code;
	const text = (key: string, params?: Readonly<Record<string, string | number>>) =>
		pluginCatalogText(plugin.id, key, params, bound);

	// Actionable "what to do next" lines replace the summary when something is needed.
	switch (plugin.id) {
		case "onebot-napcat":
			if (code === "status_unconfigured") return text("status_line_unconfigured") ?? summary;
			if (code === "status_disconnected") {
				return (
					(status.level === "error"
						? text("status_line_disconnected_restart")
						: text("status_line_disconnected")) ?? summary
				);
			}
			return summary;
		case "mcp":
			if (code === "no_servers") return text("status_line_empty") ?? summary;
			if (code === "auth_required") {
				return (
					text("status_line_auth_required", {
						count: metricNumber(status, "authRequired"),
					}) ?? summary
				);
			}
			if (code === "degraded") return text("status_line_degraded") ?? summary;
			if (code === "setup_failed") return text("status_line_setup_failed") ?? summary;
			if (code === "ready" && status.metrics?.servers !== undefined) {
				return (
					text("status_line_counts", {
						servers: metricNumber(status, "servers"),
						tools: metricNumber(status, "tools"),
					}) ?? summary
				);
			}
			return summary;
		case "acp":
			if (code === "status_unconfigured") return text("status_line_unconfigured") ?? summary;
			if (code === "status_configured" && status.metrics?.profiles !== undefined) {
				return (
					text("status_line_counts", {
						models: metricNumber(status, "models"),
						profiles: metricNumber(status, "profiles"),
					}) ?? summary
				);
			}
			return summary;
		case "skills":
			if (code === "no_paths") return text("status_line_no_paths") ?? summary;
			if (code === "diagnostics") {
				return (
					text("status_line_diagnostics", {
						diagnostics: metricNumber(status, "diagnostics"),
						enabled: metricNumber(status, "enabled"),
					}) ?? summary
				);
			}
			if (code === "ready" && status.metrics?.enabled !== undefined) {
				return joinWithClause(
					summary,
					text("status_line_counts", { enabled: metricNumber(status, "enabled") }),
				);
			}
			return summary;
		case "proactive-scheduler":
			if (code === "disabled") return text("status_line_disabled") ?? summary;
			if (code === "host_requirements_missing") {
				return text("status_line_host_missing") ?? summary;
			}
			if (code === "startup_failed") return text("status_line_startup_failed") ?? summary;
			if (code === "ready" && status.metrics !== undefined) {
				const delivered = metricNumber(status, "delivered");
				const pending = metricNumber(status, "pending");
				if (delivered > 0 || pending > 0) {
					return joinWithClause(summary, text("status_line_counts", { delivered, pending }));
				}
			}
			return summary;
		case "image-generation":
			if (code === "status_no_models") return text("status_line_no_models") ?? summary;
			if (code === "status_ready" && status.metrics?.models !== undefined) {
				return joinWithClause(
					summary,
					text("status_line_counts", { models: metricNumber(status, "models") }),
				);
			}
			return summary;
		case "video-generation": {
			if (code === "status_no_models") return text("status_line_no_models") ?? summary;
			const active = metricNumber(status, "active");
			if (code === "status_ready" && active > 0) {
				return text("status_line_generating", { active }) ?? summary;
			}
			if (code === "status_ready" && status.metrics?.models !== undefined) {
				return joinWithClause(
					summary,
					text("status_line_counts", { models: metricNumber(status, "models") }),
				);
			}
			return summary;
		}
		case "speech-generation":
			if (code === "status_ready" && status.metrics?.profiles !== undefined) {
				return joinWithClause(
					summary,
					text("status_line_counts", { profiles: metricNumber(status, "profiles") }),
				);
			}
			return summary;
		case "media-understanding":
			if (code === "no_modalities") return text("status_line_no_modalities") ?? summary;
			if (code === "status_no_models") return text("status_line_no_models") ?? summary;
			return summary;
		case "device-control":
			if (code === "status_connected") {
				const nodes = metricNumber(status, "nodes");
				if (nodes > 0) {
					return joinWithClause(summary, m.plugins_catalog_device_control_online({ nodes }));
				}
			}
			return summary;
		case "sticker-meme":
			if (status.metrics?.packs !== undefined || status.metrics?.items !== undefined) {
				return joinWithClause(
					summary,
					m.plugins_catalog_sticker_meme_counts({
						items: metricNumber(status, "items"),
						packs: metricNumber(status, "packs"),
					}),
				);
			}
			return summary;
		default:
			// Third-party plugin: show status.summary only for unknown codes.
			if (plugin.kind === "third-party" && status.summary && status.summary.trim().length > 0) {
				return status.summary;
			}
			return summary;
	}
}

/**
 * P-PL-22: Returns true when an enabled plugin needs user attention (`wait` or `bad` badge).
 * Plugins switched off in their own settings (`off`, e.g. proactive messages by default) do NOT count.
 */
export function pluginNeedsAttention(plugin: PluginRow): boolean {
	if (plugin.enabled !== 1) return false;
	const badge = pluginStatusPresentation(plugin);
	return badge !== null && (badge.state === "wait" || badge.state === "bad");
}

/** Kept for compatibility with existing callers; returns null unless badge is `wait` or `bad`. */
export function pluginProblem(plugin: PluginRow): { text: string; tone: "amber" | "terra" } | null {
	if (!pluginNeedsAttention(plugin)) return null;
	const badge = pluginStatusPresentation(plugin);
	if (badge === null) return null;
	return {
		text: badge.label ?? m.plugins_status_warning(),
		tone: badge.state === "bad" ? "terra" : "amber",
	};
}

/**
 * P-PL-20: Stable ordering inside a group.
 * First-party rows follow the P-PL-19 table order; third-party rows follow alphabetically by name.
 * Enabling, disabling, or status changes never move a row.
 */
export function sortPluginsFixed(rows: readonly PluginRow[]): PluginRow[] {
	return rows.toSorted((left, right) => {
		const leftRank = FIRST_PARTY_RANK.get(left.id) ?? Number.MAX_SAFE_INTEGER;
		const rightRank = FIRST_PARTY_RANK.get(right.id) ?? Number.MAX_SAFE_INTEGER;
		if (leftRank !== rightRank) return leftRank - rightRank;
		return left.name.localeCompare(right.name);
	});
}

/** @deprecated Use `sortPluginsFixed` — P-PL-20 forbids reordering rows by runtime status. */
export function sortPluginsByProblem(rows: readonly PluginRow[]): PluginRow[] {
	return sortPluginsFixed(rows);
}
