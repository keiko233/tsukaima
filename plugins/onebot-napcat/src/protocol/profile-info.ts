export interface OneBotLoginInfo {
	readonly nickname?: string;
	readonly userId: string;
}

export interface OneBotStrangerInfo {
	readonly nickname?: string;
	readonly userId: string;
}

export interface OneBotGroupInfo {
	readonly groupId: string;
	readonly groupName?: string;
}

export interface OneBotGroupMemberInfo {
	readonly card?: string;
	readonly groupId: string;
	readonly nickname?: string;
	readonly role?: string;
	readonly userId: string;
}

export interface OneBotGroupMemberSummary {
	readonly card?: string;
	readonly displayName: string;
	readonly lastSentTimeMs?: number;
	readonly nickname?: string;
	readonly role?: string;
	readonly title?: string;
	readonly userId: string;
}

export interface OneBotGroupMemberListResult {
	readonly groupId: string;
	readonly matched: number;
	readonly members: readonly OneBotGroupMemberSummary[];
	readonly total: number;
	readonly truncated: boolean;
}

const DEFAULT_MEMBER_LIST_LIMIT = 50;
const MAX_MEMBER_LIST_LIMIT = 200;

const recordOf = (value: unknown): Record<string, unknown> | undefined =>
	typeof value === "object" && value !== null && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: undefined;

const stringOf = (value: unknown): string | undefined =>
	typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;

const idStringOf = (value: unknown): string | undefined => {
	if (typeof value === "string" && value.trim().length > 0) return value.trim();
	if (typeof value === "number" && Number.isFinite(value)) return String(Math.trunc(value));
	return undefined;
};

const unwrapData = (raw: unknown): Record<string, unknown> | undefined => {
	const outer = recordOf(raw);
	return recordOf(outer?.data) ?? outer;
};

export function parseOneBotLoginInfo(raw: unknown): OneBotLoginInfo | undefined {
	const item = unwrapData(raw);
	const userId = idStringOf(item?.user_id) ?? idStringOf(item?.userId);
	if (userId === undefined) return undefined;
	const nickname = stringOf(item?.nickname) ?? stringOf(item?.nick);
	return { ...(nickname === undefined ? {} : { nickname }), userId };
}

export function parseOneBotStrangerInfo(
	raw: unknown,
	requestedUserId: string,
): OneBotStrangerInfo | undefined {
	const item = unwrapData(raw);
	const resolvedId = idStringOf(item?.user_id) ?? idStringOf(item?.userId);
	if (resolvedId !== undefined && resolvedId !== requestedUserId) return undefined;
	const nickname = stringOf(item?.nickname) ?? stringOf(item?.nick) ?? stringOf(item?.name);
	if (resolvedId === undefined && nickname === undefined) return undefined;
	return { ...(nickname === undefined ? {} : { nickname }), userId: resolvedId ?? requestedUserId };
}

export function parseOneBotGroupInfo(
	raw: unknown,
	requestedGroupId: string,
): OneBotGroupInfo | undefined {
	const item = unwrapData(raw);
	const resolvedId = idStringOf(item?.group_id) ?? idStringOf(item?.groupId);
	if (resolvedId !== undefined && resolvedId !== requestedGroupId) return undefined;
	const groupName = stringOf(item?.group_name) ?? stringOf(item?.groupName);
	if (resolvedId === undefined && groupName === undefined) return undefined;
	return {
		groupId: resolvedId ?? requestedGroupId,
		...(groupName === undefined ? {} : { groupName }),
	};
}

export function parseOneBotGroupMemberInfo(
	raw: unknown,
	requestedGroupId: string,
	requestedUserId: string,
): OneBotGroupMemberInfo | undefined {
	const item = unwrapData(raw);
	const resolvedUser = idStringOf(item?.user_id) ?? idStringOf(item?.userId);
	if (resolvedUser !== undefined && resolvedUser !== requestedUserId) return undefined;
	const card = stringOf(item?.card);
	const nickname = stringOf(item?.nickname) ?? stringOf(item?.nick);
	const role = stringOf(item?.role);
	if (
		resolvedUser === undefined &&
		card === undefined &&
		nickname === undefined &&
		role === undefined
	) {
		return undefined;
	}
	return {
		...(card === undefined ? {} : { card }),
		groupId: idStringOf(item?.group_id) ?? idStringOf(item?.groupId) ?? requestedGroupId,
		...(nickname === undefined ? {} : { nickname }),
		...(role === undefined ? {} : { role }),
		userId: requestedUserId,
	};
}

const timestampMsOf = (value: unknown): number | undefined => {
	const numeric =
		typeof value === "number"
			? value
			: typeof value === "string" && value.trim().length > 0
				? Number(value.trim())
				: Number.NaN;
	if (!Number.isFinite(numeric) || numeric <= 0) return undefined;
	return numeric < 10_000_000_000 ? Math.trunc(numeric * 1_000) : Math.trunc(numeric);
};

export function parseOneBotGroupMemberList(
	raw: unknown,
	requestedGroupId: string,
	options?: { readonly limit?: number; readonly query?: string },
): OneBotGroupMemberListResult {
	const outer = recordOf(raw);
	const list = Array.isArray(raw)
		? raw
		: Array.isArray(outer?.members)
			? outer.members
			: Array.isArray(outer?.data)
				? outer.data
				: [];
	const all: OneBotGroupMemberSummary[] = [];
	for (const entry of list) {
		const item = recordOf(entry);
		const userId = idStringOf(item?.user_id) ?? idStringOf(item?.userId);
		if (userId === undefined) continue;
		const card = stringOf(item?.card);
		const nickname = stringOf(item?.nickname) ?? stringOf(item?.nick);
		const role = stringOf(item?.role);
		const title = stringOf(item?.title) ?? stringOf(item?.special_title);
		const lastSentTimeMs = timestampMsOf(item?.last_sent_time ?? item?.lastSentTime);
		all.push({
			...(card === undefined ? {} : { card }),
			displayName: card ?? nickname ?? userId,
			...(lastSentTimeMs === undefined ? {} : { lastSentTimeMs }),
			...(nickname === undefined ? {} : { nickname }),
			...(role === undefined ? {} : { role }),
			...(title === undefined ? {} : { title }),
			userId,
		});
	}
	const needle = options?.query?.trim().toLowerCase();
	const filtered =
		needle === undefined || needle.length === 0
			? all
			: all.filter((member) =>
					[
						member.userId,
						member.displayName,
						member.card,
						member.nickname,
						member.title,
						member.role,
					]
						.filter((field): field is string => field !== undefined)
						.some((field) => field.toLowerCase().includes(needle)),
				);
	const sorted = filtered.toSorted((left, right) => {
		const delta = (right.lastSentTimeMs ?? 0) - (left.lastSentTimeMs ?? 0);
		if (delta !== 0) return delta;
		return left.displayName.localeCompare(right.displayName);
	});
	const limit = Math.min(
		MAX_MEMBER_LIST_LIMIT,
		Math.max(1, Math.trunc(options?.limit ?? DEFAULT_MEMBER_LIST_LIMIT)),
	);
	const members = sorted.slice(0, limit);
	return {
		groupId: requestedGroupId,
		matched: filtered.length,
		members,
		total: all.length,
		truncated: filtered.length > members.length,
	};
}
