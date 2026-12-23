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
