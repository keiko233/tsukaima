/**
 * T3: Removes only the exact text that was submitted, preserving anything typed
 * while the `admin.goals.send` request was in flight.
 */
export function clearSentGoalText(current: string, sentRaw: string): string {
	if (current === sentRaw) return "";
	if (current.startsWith(sentRaw)) {
		return current.slice(sentRaw.length).replace(/^\s+/u, "");
	}
	const trimmedSent = sentRaw.trim();
	if (trimmedSent.length > 0 && current.startsWith(trimmedSent)) {
		return current.slice(trimmedSent.length).replace(/^\s+/u, "");
	}
	return current;
}
