"use client";

import { definePluginUi } from "@tsukaima/sdk/ui";
import { i18n } from "./i18n.ts";
import { StickerCandidatesPanel } from "./ui-candidates.tsx";
import { StickerImportPanel } from "./ui-import-export.tsx";
import { StickerLibraryPanel } from "./ui-library.tsx";
import { StickerSettingsPanel } from "./ui-settings.tsx";
import { StickerSidebar } from "./ui-sidebar.tsx";

export default definePluginUi({
	description: (t) => t("plugin_description"),
	displayName: (t) => t("plugin_name"),
	i18n,
	icon: "sticker",
	layout: "fullbleed",
	pinnable: true,
	sidebar: {
		component: StickerSidebar,
		mode: "custom",
	},
	surface: "workbench",
	panels: [
		{
			component: StickerLibraryPanel,
			icon: "sticker",
			id: "library",
			title: (t) => t("panel_library"),
		},
		{
			component: StickerCandidatesPanel,
			icon: "list",
			id: "candidates",
			title: (t) => t("panel_review"),
		},
		{
			component: StickerImportPanel,
			icon: "folder",
			id: "import",
			title: (t) => t("panel_import"),
		},
		{
			component: StickerSettingsPanel,
			icon: "settings",
			id: "settings",
			rendersConfig: true,
			title: (t) => t("panel_settings"),
		},
	],
});
