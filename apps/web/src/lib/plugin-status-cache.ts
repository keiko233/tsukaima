import { isSamePluginStatusSemantic, type PluginRow } from "@tsukaima/contracts";

/**
 * Updates cached plugin rows on an SSE `plugin.status` event only when the semantic status
 * payload actually changed (ignoring `updatedAt`), breaking `setQueryData` render loops.
 */
export function updatePluginRowsWithStatus(
	rows: readonly PluginRow[],
	pluginId: string,
	status: PluginRow["status"],
): PluginRow[] | null {
	const index = rows.findIndex((row) => row.id === pluginId);
	if (index === -1) return null;
	const current = rows[index];
	if (current === undefined || isSamePluginStatusSemantic(current.status, status)) {
		return null;
	}
	const next = rows.slice();
	next[index] = { ...current, status };
	return next;
}
