import type { PaletteGroupResult } from "./types";

/**
 * Library media rows stay omitted until the /library/media page lands (P-SH-13, IA-04).
 */
export function useLibraryPaletteProvider(
	_debouncedQuery: string,
	_enabled: boolean,
): PaletteGroupResult {
	return { items: [], loading: false };
}
