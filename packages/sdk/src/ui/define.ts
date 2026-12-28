"use client";

import type { ComponentType, ReactNode } from "react";
import type { PluginI18nSource } from "../i18n/index.ts";

export type PluginPanelIcon =
	| "activity"
	| "audio-lines"
	| "bell-ring"
	| "book-open"
	| "brain"
	| "chart"
	| "film"
	| "folder"
	| "history"
	| "image"
	| "list"
	| "message"
	| "message-circle"
	| "mic"
	| "monitor"
	| "monitor-smartphone"
	| "plug"
	| "puzzle"
	| "scan-eye"
	| "server"
	| "settings"
	| "shield"
	| "smile"
	| "square-terminal"
	| "sticker"
	| "terminal";

/**
 * Classifies how the WebUI presents a plugin across navigation and workspace surfaces:
 * - `workbench`: rich multi-view or asset/control console that can own a sidebar and be pinned to the rail.
 * - `channel`: messaging transport/account connector.
 * - `extension`: lightweight capability or provider configuration plugin.
 */
export type PluginUiSurface = "workbench" | "channel" | "extension";

/** Content column width policy inside the plugin workspace host. */
export type PluginUiLayout = "narrow" | "wide" | "fullbleed";

/** Declares whether and how a plugin occupies the unified AdminShell sidebar slot. */
export type PluginSidebarDefinition =
	| { readonly mode: "none" }
	| { readonly mode: "panels" }
	| { readonly mode: "custom"; readonly component: ComponentType };

export interface PluginPanelDefinition {
	readonly id: string;
	readonly title: (t: (key: string) => string) => string;
	readonly icon?: PluginPanelIcon;
	readonly component: ComponentType;
	/**
	 * The panel renders the plugin's configuration form itself, or the schema has no fields.
	 */
	readonly rendersConfig?: boolean;
}

export interface PluginUiModuleDefinition {
	/** Localized display name for the plugin page header and sidebar. */
	readonly displayName?: (t: (key: string) => string) => string;
	readonly description?: (t: (key: string) => string) => string;
	readonly icon?: PluginPanelIcon;
	/** Surface role for grouping and workspace presentation. Defaults to `"extension"`. */
	readonly surface?: PluginUiSurface;
	/** Content width policy. Defaults to `"narrow"`. */
	readonly layout?: PluginUiLayout;
	/** Allows users to pin the plugin directly to the primary AppRail. */
	readonly pinnable?: boolean;
	/** Optional sidebar behavior inside the unified AdminShell. Defaults to `{ mode: "none" }`. */
	readonly sidebar?: PluginSidebarDefinition;
	/** Optional predicate letting a plugin render its own header for specific sub-views (e.g. `server:<id>`). */
	readonly selfFramedSubView?: (subView: string | undefined) => boolean;
	/** Paraglide binding or dictionary source. Omit for host-language-only panels. */
	readonly i18n?: PluginI18nSource;
	readonly panels: readonly PluginPanelDefinition[];
}

/** Identity helper for a trusted plugin browser entry. */
export function definePluginUi(definition: PluginUiModuleDefinition): PluginUiModuleDefinition {
	return definition;
}

export type PluginUiModule = { readonly default: PluginUiModuleDefinition };

export type PluginUiLoader = () => Promise<PluginUiModule | { readonly default: PluginUiModule }>;

export interface ResolvedPluginUi {
	readonly pluginId: string;
	readonly displayName: (t: (key: string) => string) => string;
	readonly description: (t: (key: string) => string) => string;
	readonly icon?: PluginPanelIcon;
	readonly surface: PluginUiSurface;
	readonly layout: PluginUiLayout;
	readonly pinnable: boolean;
	readonly sidebar: PluginSidebarDefinition;
	readonly panels: readonly PluginPanelDefinition[];
}

export function resolvePluginUi(
	pluginId: string,
	definition: PluginUiModuleDefinition,
): ResolvedPluginUi {
	const surface: PluginUiSurface = definition.surface ?? "extension";
	const layout: PluginUiLayout = definition.layout ?? (surface === "workbench" ? "wide" : "narrow");
	const sidebar: PluginSidebarDefinition = definition.sidebar ?? { mode: "none" };
	return {
		description: definition.description ?? (() => ""),
		displayName: definition.displayName ?? (() => pluginId),
		...(definition.icon === undefined ? {} : { icon: definition.icon }),
		layout,
		panels: definition.panels,
		pinnable: definition.pinnable ?? surface === "workbench",
		pluginId,
		sidebar,
		surface,
	};
}

/**
 * Plugin-owned UI rendered once by the persistent WebUI shell, outside any route panel.
 * Use this for floating windows and other surfaces that must survive navigation.
 */
export interface PluginOverlayDefinition {
	readonly component: ComponentType;
	/** Paraglide binding or dictionary source. Omit for host-language-only overlays. */
	readonly i18n?: PluginI18nSource;
}

/** Identity helper for a trusted plugin overlay entry. */
export function definePluginOverlay(definition: PluginOverlayDefinition): PluginOverlayDefinition {
	return definition;
}

export type PluginOverlayModule = { readonly default: PluginOverlayDefinition };

export type PluginOverlayLoader = () => Promise<PluginOverlayModule>;

export type PluginUiHost = (props: {
	readonly pluginId: string;
	readonly fallback: ReactNode;
}) => ReactNode;
