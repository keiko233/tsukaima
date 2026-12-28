import type { PluginI18n, PluginI18nSource } from "@tsukaima/sdk/i18n";
import { m } from "@/paraglide/messages";
import { getLocale } from "@/paraglide/runtime";

interface I18nModule {
	readonly i18n?: PluginI18nSource;
}

let rawCatalogs: Readonly<Record<string, I18nModule>> = {};
try {
	// Keep the macro call unguarded so Vite statically transforms it into an eager map;
	// Bun test throws when calling `import.meta.glob`, which falls back to `{}`.
	rawCatalogs = import.meta.glob("../../../../plugins/*/src/i18n.ts", {
		eager: true,
	}) as Record<string, I18nModule>;
} catch {
	rawCatalogs = {};
}

const catalogSources = new Map<string, PluginI18nSource>();
for (const [path, mod] of Object.entries(rawCatalogs)) {
	const match = /\/plugins\/([^/]+)\/src\/i18n\.ts$/u.exec(path);
	const pluginId = match?.[1];
	if (pluginId !== undefined && mod.i18n !== undefined) {
		catalogSources.set(pluginId, mod.i18n);
	}
}

/**
 * Plugins whose catalogs cannot be edited directly here (`device-control`, `sticker-meme`)
 * or that have no plugin package (`history`, `memory`) supply their P-PL-19/22/23 strings
 * from `apps/web/messages/plugins/`.
 */
const HOST_NAME_GETTERS: Readonly<Record<string, () => string>> = {
	"device-control": () => m.plugins_catalog_device_control_name(),
	history: () => m.plugins_catalog_history_name(),
	memory: () => m.plugins_catalog_memory_name(),
	"sticker-meme": () => m.plugins_catalog_sticker_meme_name(),
};

const HOST_SUMMARY_GETTERS: Readonly<Record<string, () => string>> = {
	"device-control": () => m.plugins_catalog_device_control_summary(),
	history: () => m.plugins_catalog_history_summary(),
	memory: () => m.plugins_catalog_memory_summary(),
	"sticker-meme": () => m.plugins_catalog_sticker_meme_summary(),
};

const HOST_METRIC_GETTERS: Readonly<Record<string, Readonly<Record<string, () => string>>>> = {
	"device-control": {
		autopilots: () => m.plugins_catalog_device_control_metric_autopilots(),
		nodes: () => m.plugins_catalog_device_control_metric_nodes(),
		targets: () => m.plugins_catalog_device_control_metric_targets(),
		watchers: () => m.plugins_catalog_device_control_metric_watchers(),
	},
	"sticker-meme": {
		items: () => m.plugins_catalog_sticker_meme_metric_items(),
		packs: () => m.plugins_catalog_sticker_meme_metric_packs(),
		pending: () => m.plugins_catalog_sticker_meme_metric_pending(),
		sends: () => m.plugins_catalog_sticker_meme_metric_sends(),
	},
};

function currentLocale(): string {
	try {
		return getLocale();
	} catch {
		return "en";
	}
}

/** Returns the bound i18n catalog for a plugin, loaded from its lightweight `i18n.ts` alone. */
export function pluginCatalogI18n(pluginId: string, locale = currentLocale()): PluginI18n | null {
	const source = catalogSources.get(pluginId);
	if (source === undefined) return null;
	return source.bind(locale);
}

/** Looks up a message key in a plugin's bound catalog, returning `undefined` when missing. */
export function pluginCatalogText(
	pluginId: string,
	key: string,
	params?: Readonly<Record<string, string | number>>,
	bound?: PluginI18n | null,
): string | undefined {
	const i18n = bound === undefined ? pluginCatalogI18n(pluginId) : bound;
	if (i18n === null) return undefined;
	const value = i18n.t(key, params);
	return value === key ? undefined : value;
}

/**
 * Single source of truth for a plugin's localized display name (P-PL-19).
 * Uses host catalog entries for `history`, `memory`, `device-control`, and `sticker-meme`,
 * then the plugin's own `plugin_name`, and finally the manifest `name` (third-party).
 */
export function resolvePluginDisplayName(
	plugin: { readonly id: string; readonly kind?: string; readonly name: string },
	bound?: PluginI18n | null,
): string {
	const hostName = HOST_NAME_GETTERS[plugin.id];
	if (hostName !== undefined) return hostName();
	if (plugin.kind !== "third-party") {
		const translated = pluginCatalogText(plugin.id, "plugin_name", undefined, bound);
		if (translated !== undefined && translated.length > 0) return translated;
	}
	return plugin.name;
}

/**
 * Single source of truth for a plugin's plain one-line summary (P-PL-19).
 * Returns `undefined` for third-party plugins until manifest summaries exist (GAP-25).
 */
export function resolvePluginSummary(
	plugin: { readonly id: string; readonly kind?: string },
	bound?: PluginI18n | null,
): string | undefined {
	const hostSummary = HOST_SUMMARY_GETTERS[plugin.id];
	if (hostSummary !== undefined) return hostSummary();
	if (plugin.kind === "third-party") return undefined;
	const translated = pluginCatalogText(plugin.id, "plugin_summary", undefined, bound);
	return translated !== undefined && translated.length > 0 ? translated : undefined;
}

/**
 * Localizes a status metric key for About views (P-PL-23).
 * Returns `undefined` when no localized label exists so third-party keys render in mono.
 */
export function resolvePluginMetricLabel(
	plugin: { readonly id: string; readonly kind?: string },
	metricKey: string,
	bound?: PluginI18n | null,
): string | undefined {
	const hostMetric = HOST_METRIC_GETTERS[plugin.id]?.[metricKey];
	if (hostMetric !== undefined) return hostMetric();
	if (plugin.kind === "third-party") return undefined;
	return pluginCatalogText(plugin.id, `metric_${metricKey}`, undefined, bound);
}
