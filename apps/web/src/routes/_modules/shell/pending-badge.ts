export const PENDING_MEMORY_BADGE_CAP = 50;

export function formatPendingMemoryBadge(
	count: number,
	cap = PENDING_MEMORY_BADGE_CAP,
): string {
	return count > cap ? `${cap}+` : String(count);
}
