import type { PluginRow, PluginStatusSnapshot } from "@/lib/api";
import { m } from "@/paraglide/messages";

export type PluginGroupId = "channels" | "providers" | "tools" | "tasks" | "other";

export const PLUGIN_GROUP_ORDER: readonly PluginGroupId[] = [
	"channels",
	"providers",
	"tools",
	"tasks",
	"other",
];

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

export function providesChannel(plugin: PluginRow): boolean {
	return plugin.permissions.some(
		(permission) => permission === "channel.manage" || permission === "channel.interact",
	);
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
