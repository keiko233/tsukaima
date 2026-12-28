import type { PluginPanelIcon, PluginUiSurface } from "@tsukaima/sdk/ui";
import type { PluginRow, PluginStatusSnapshot } from "@/lib/api";
import { statusFromPluginLevel, type StatusPresentation } from "@/lib/status";
import { m } from "@/paraglide/messages";

export type PluginGroupId = "channels" | "providers" | "tools" | "tasks" | "other";

export const PLUGIN_GROUP_ORDER: readonly PluginGroupId[] = [
	"channels",
	"providers",
	"tools",
	"tasks",
	"other",
];

export const PLUGIN_SURFACE_ORDER: readonly PluginUiSurface[] = [
	"workbench",
	"channel",
	"extension",
];

const WORKBENCH_PLUGIN_IDS = new Set([
	"acp",
	"device-control",
	"mcp",
	"speech-generation",
	"sticker-meme",
]);

const BUILTIN_PLUGIN_ICONS: Record<string, PluginPanelIcon> = {
	acp: "terminal",
	"device-control": "monitor-smartphone",
	"image-generation": "image",
	mcp: "plug",
	"media-understanding": "image",
	"onebot-napcat": "plug",
	"proactive-scheduler": "activity",
	skills: "puzzle",
	"speech-generation": "mic",
	"sticker-meme": "sticker",
	"video-generation": "image",
};

export function pluginGroupLabel(group: PluginGroupId): string {
	switch (group) {
		case "channels":
			return m.plugins_group_channels();
		case "providers":
			return m.plugins_group_providers();
		case "tools":
			return m.plugins_group_tools();
		case "tasks":
			return m.plugins_group_tasks();
		case "other":
			return m.plugins_group_other();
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

export function isPluginPinnable(plugin: PluginRow): boolean {
	return pluginSurface(plugin) === "workbench";
}

export function pluginRailIcon(pluginId: string): PluginPanelIcon {
	return BUILTIN_PLUGIN_ICONS[pluginId] ?? "puzzle";
}

/** The manifest has no explicit category, so derive it from what the plugin provides. */
export function pluginGroup(plugin: PluginRow): PluginGroupId {
	if (providesChannel(plugin)) return "channels";
	if (plugin.modelProviders.length > 0) return "providers";
	if (plugin.permissions.some((permission) => permission.startsWith("tasks."))) return "tasks";
	if (plugin.tools.length > 0) return "tools";
	return "other";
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

/** Only problems are surfaced; healthy and disabled plugins show no status. */
export function pluginProblem(plugin: PluginRow): { text: string; tone: "amber" | "terra" } | null {
	if (plugin.enabled !== 1) return null;
	const level = plugin.status?.level;
	if (level === "error") return { text: m.plugins_status_error(), tone: "terra" };
	if (level === "warning") return { text: m.plugins_status_warning(), tone: "amber" };
	if (isStale(plugin.status)) return { text: m.plugins_status_stale(), tone: "amber" };
	return null;
}

/** Maps a plugin's live status snapshot to the v2 StatusBadge presentation (ST-12, P-PL-01). */
export function pluginStatusPresentation(plugin: PluginRow): StatusPresentation | null {
	if (plugin.enabled !== 1) return null;
	const status = plugin.status;
	if (status === null) return null;
	if (status.level === "error") return statusFromPluginLevel("error");
	if (status.level === "warning") return statusFromPluginLevel("warning");
	if (isStale(status)) {
		return { state: "unknown", label: m.plugins_status_stale() };
	}
	return statusFromPluginLevel(status.level, { enabled: true, reported: true });
}

function problemRank(plugin: PluginRow): number {
	if (plugin.enabled !== 1) return 3;
	const level = plugin.status?.level;
	if (level === "error") return 0;
	if (level === "warning") return 1;
	if (isStale(plugin.status)) return 2;
	return 3;
}

/** Sorts plugins with active problems (error, warning, stale) first inside each group (P-PL-01). */
export function sortPluginsByProblem(rows: readonly PluginRow[]): PluginRow[] {
	return rows.toSorted((left, right) => {
		const diff = problemRank(left) - problemRank(right);
		if (diff !== 0) return diff;
		return left.name.localeCompare(right.name);
	});
}
