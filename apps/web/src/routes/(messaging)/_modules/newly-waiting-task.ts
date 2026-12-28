/**
 * Returns whether the background tasks disclosure should auto-open for newly waiting tasks (C12).
 * Mutates `seenWaitingIds` to remember ids that have already triggered an auto-open and forgets
 * ids that are no longer waiting.
 */
export function detectNewlyWaitingTask(
	waitingIds: readonly string[],
	seenWaitingIds: Set<string>,
): boolean {
	const currentSet = new Set(waitingIds);
	for (const id of seenWaitingIds) {
		if (!currentSet.has(id)) seenWaitingIds.delete(id);
	}
	let hasNew = false;
	for (const id of waitingIds) {
		if (!seenWaitingIds.has(id)) {
			seenWaitingIds.add(id);
			hasNew = true;
		}
	}
	return hasNew;
}
