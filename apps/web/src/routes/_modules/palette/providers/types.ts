import type { PaletteItem } from "@tsukaima/ui";

export type AppPaletteItem = PaletteItem & {
	matched?: boolean;
	keepOpen?: boolean;
};

export interface PaletteGroupResult {
	readonly items: readonly AppPaletteItem[];
	readonly loading: boolean;
}
