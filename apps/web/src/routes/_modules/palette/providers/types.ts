import type { PaletteItem } from "@tsukaima/ui";

export interface PaletteGroupResult {
	readonly items: readonly PaletteItem[];
	readonly loading: boolean;
}
