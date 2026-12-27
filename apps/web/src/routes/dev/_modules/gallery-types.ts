import type { ComponentType } from "react";
import type { Locale } from "@/paraglide/runtime";

export type GalleryTheme = "light" | "dark";
export type GalleryWidth = "desktop" | "390";

export type GalleryCategoryId =
	| "foundations"
	| "states"
	| "actions"
	| "controls"
	| "overlays"
	| "content";

export interface GallerySearchParams {
	theme?: GalleryTheme;
	width?: GalleryWidth;
	lang?: Locale;
	open?: string;
}

export interface GallerySectionProps {
	locale: Locale;
	width: GalleryWidth;
	openKey: string | undefined;
	onOpenKeyChange: (key: string | undefined) => void;
	onThemeChange: (theme: GalleryTheme) => void;
}

export interface GalleryEntry {
	/** Stable kebab-case anchor id (`#<id>`). */
	readonly id: string;
	/** Exact component name for `data-gallery="<name>"`. */
	readonly name: string;
	/** Category shown in the left index sidebar. */
	readonly category: GalleryCategoryId;
	/** All exported component symbols from `@tsukaima/ui` covered by this entry. */
	readonly exports: readonly string[];
	/** Spec rule references (e.g. `["C-BTN-01", "C-BTN-02"]`). */
	readonly rules: readonly string[];
	/** Optional `?open=<key>` values that open this overlay. */
	readonly openKeys?: readonly string[];
	/** Search keywords beyond name and exports. */
	readonly keywords?: readonly string[];
	/** Live renderer using the real `@tsukaima/ui` component. */
	readonly render: ComponentType<GallerySectionProps>;
}

export interface GalleryCategoryMeta {
	readonly id: GalleryCategoryId;
	readonly labelKey:
		| "gallery_cat_foundations"
		| "gallery_cat_states"
		| "gallery_cat_actions"
		| "gallery_cat_controls"
		| "gallery_cat_overlays"
		| "gallery_cat_content";
}

export const GALLERY_CATEGORIES: readonly GalleryCategoryMeta[] = [
	{ id: "foundations", labelKey: "gallery_cat_foundations" },
	{ id: "states", labelKey: "gallery_cat_states" },
	{ id: "actions", labelKey: "gallery_cat_actions" },
	{ id: "controls", labelKey: "gallery_cat_controls" },
	{ id: "overlays", labelKey: "gallery_cat_overlays" },
	{ id: "content", labelKey: "gallery_cat_content" },
];
