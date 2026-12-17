import { GOAL_NOTEBOOK_KEY_PATTERN } from "@tsukaima/contracts";

const MAX_KEY_LENGTH = 48;
const MAX_PART_LENGTH = 20;
const NOTEBOOK_OWNER_PREFIX = "goal-";

/** Fields the key derivation reads; a `GoalRecord` satisfies this structurally. */
export interface GoalNotebookKeyInput {
	readonly adapterKind: string;
	readonly goalId: string;
	readonly notebookKey?: string | null | undefined;
	readonly originChatKind: string | null;
	readonly ownerPlatformId: string | null;
	readonly ownerUserId: string | null;
	readonly parentChatObjectId: string | null;
	readonly targetId: string | null;
}

/**
 * NFKC, lowercase, collapse everything outside `[a-z0-9]` to `-`, trim `-`, cap the length.
 * Never returns an empty string: `fallback` is slugged the same way when `raw` degenerates.
 */
export function toAsciiNotebookSlug(
	raw: string | null | undefined,
	fallback: string,
	maxLength = MAX_PART_LENGTH,
): string {
	const slug = (value: string): string =>
		value
			.normalize("NFKC")
			.toLowerCase()
			.replace(/[^a-z0-9]+/gu, "-")
			.replace(/^-+|-+$/gu, "")
			.slice(0, maxLength)
			.replace(/-+$/gu, "");
	const primary = slug(raw ?? "");
	if (primary.length > 0) return primary;
	const secondary = slug(fallback);
	return secondary.length > 0 ? secondary : "goal";
}

function finishKey(parts: readonly string[], fallbackId: string): string {
	const joined = parts
		.join("-")
		.slice(0, MAX_KEY_LENGTH)
		.replace(/^-+|-+$/gu, "");
	if (GOAL_NOTEBOOK_KEY_PATTERN.test(joined)) return joined;
	return toAsciiNotebookSlug(fallbackId, "goal", MAX_KEY_LENGTH);
}

/**
 * Single pure source of truth for a Goal's notebook key. An explicit, already validated key wins.
 * Otherwise the key is derived from the adapter, target and origin. Group-origin keys carry the
 * parent chat so notes written in a private chat are never auto-shared with a group by default.
 */
export function resolveGoalNotebookKey(input: GoalNotebookKeyInput): string {
	const explicit = input.notebookKey;
	if (explicit !== null && explicit !== undefined && GOAL_NOTEBOOK_KEY_PATTERN.test(explicit)) {
		return explicit;
	}
	const groupSuffix =
		input.originChatKind === "group"
			? ["g", toAsciiNotebookSlug(input.parentChatObjectId, input.goalId, 14)]
			: [];
	if (input.adapterKind === "device") {
		return finishKey(
			["device", toAsciiNotebookSlug(input.targetId, "none", 20), ...groupSuffix],
			input.goalId,
		);
	}
	const owner = input.ownerUserId ?? input.ownerPlatformId ?? input.parentChatObjectId;
	return finishKey(
		[
			toAsciiNotebookSlug(input.adapterKind, "workflow", 12),
			toAsciiNotebookSlug(owner, input.goalId, 20),
			...groupSuffix,
		],
		input.goalId,
	);
}

/** VFS `project` owner id backing `/projects/goal-<key>/`. */
export function notebookProjectOwnerId(notebookKey: string): string {
	return `${NOTEBOOK_OWNER_PREFIX}${notebookKey}`;
}
