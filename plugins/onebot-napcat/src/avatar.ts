import type {
	OutboundTarget,
	PluginConversationsApi,
	PluginLogger,
	PluginMediaApi,
	PluginMediaRecord,
} from "@tsukaima/sdk";
import type { OneBotActionActor } from "./actions.ts";
import type { OneBotChannelAdapter } from "./adapter.ts";
import type { OneBotPluginConfig } from "./config.ts";
import { MAX_VIEW_IMAGE_BYTES } from "./view-image.ts";

export type QqAvatarKind = "user" | "group";
export type QqAvatarSize = 40 | 100 | 140 | 640;

const ALLOWED_AVATAR_SIZES: readonly QqAvatarSize[] = [40, 100, 140, 640];
const DEFAULT_AVATAR_SIZE: QqAvatarSize = 640;
const QQ_NUMERIC_ID_PATTERN = /^[1-9]\d{0,19}$/u;

export interface ViewedOneBotAvatarResult {
	readonly avatarKind: QqAvatarKind;
	readonly data: string;
	readonly displayName?: string;
	readonly groupId?: string;
	readonly isSelf?: boolean;
	readonly mediaId?: string;
	readonly mimeType: string;
	readonly sha256?: string;
	readonly size: QqAvatarSize;
	readonly sizeBytes: number;
	readonly userId?: string;
}

export interface ViewOneBotAvatarDeps {
	readonly actor: OneBotActionActor;
	readonly adapter: OneBotChannelAdapter;
	readonly conversations: PluginConversationsApi | undefined;
	readonly crossChatDenial: (
		target: OutboundTarget,
		actor: OneBotActionActor,
	) => Promise<string | undefined>;
	readonly input: Record<string, unknown>;
	readonly isCrossChat: (target: OutboundTarget, actor: OneBotActionActor) => boolean;
	readonly logger: PluginLogger;
	readonly media: PluginMediaApi | undefined;
	readonly settings: OneBotPluginConfig;
}

export const isValidQqNumericId = (value: string): boolean => QQ_NUMERIC_ID_PATTERN.test(value);

export function buildQqUserAvatarUrl(userId: string, size: QqAvatarSize = 640): string {
	if (!isValidQqNumericId(userId)) throw new Error("invalid-qq-user-id");
	return `https://q1.qlogo.cn/g?b=qq&nk=${userId}&s=${size}`;
}

export function buildQqGroupAvatarUrl(groupId: string, size: QqAvatarSize = 640): string {
	if (!isValidQqNumericId(groupId)) throw new Error("invalid-qq-group-id");
	return `https://p.qlogo.cn/gh/${groupId}/${groupId}/${size}/`;
}

function sniffAvatarMime(bytes: Uint8Array): string {
	if (bytes.byteLength >= 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
		return "image/jpeg";
	}
	if (
		bytes.byteLength >= 8 &&
		bytes[0] === 0x89 &&
		bytes[1] === 0x50 &&
		bytes[2] === 0x4e &&
		bytes[3] === 0x47 &&
		bytes[4] === 0x0d &&
		bytes[5] === 0x0a &&
		bytes[6] === 0x1a &&
		bytes[7] === 0x0a
	) {
		return "image/png";
	}
	if (
		bytes.byteLength >= 6 &&
		bytes[0] === 0x47 &&
		bytes[1] === 0x49 &&
		bytes[2] === 0x46 &&
		bytes[3] === 0x38 &&
		(bytes[4] === 0x37 || bytes[4] === 0x39) &&
		bytes[5] === 0x61
	) {
		return "image/gif";
	}
	if (
		bytes.byteLength >= 12 &&
		bytes[0] === 0x52 &&
		bytes[1] === 0x49 &&
		bytes[2] === 0x46 &&
		bytes[3] === 0x46 &&
		bytes[8] === 0x57 &&
		bytes[9] === 0x45 &&
		bytes[10] === 0x42 &&
		bytes[11] === 0x50
	) {
		return "image/webp";
	}
	return "image/jpeg";
}

function asPlainRecord(value: unknown): Record<string, unknown> {
	if (typeof value === "string") {
		const trimmed = value.trim();
		if (trimmed.startsWith("{") && trimmed.endsWith("}")) {
			try {
				const parsed = JSON.parse(trimmed) as unknown;
				if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
					return parsed as Record<string, unknown>;
				}
			} catch {}
		}
	}
	return typeof value === "object" && value !== null && !Array.isArray(value)
		? (value as Record<string, unknown>)
		: {};
}

const toRawId = (value: unknown): string | undefined => {
	if (typeof value === "string" && value.trim().length > 0) return value.trim();
	if (typeof value === "number" && Number.isFinite(value)) return String(Math.trunc(value));
	return undefined;
};

const pickRawId = (
	record: Record<string, unknown>,
	keys: readonly string[],
): string | undefined => {
	for (const key of keys) {
		const value = toRawId(record[key]);
		if (value !== undefined) return value;
	}
	return undefined;
};

function cleanUserReference(raw: string): string {
	const trimmed = raw.trim();
	const cqAt = /^\[CQ:at,[^\]]*\bqq=(\d+)\b[^\]]*\]$/iu.exec(trimmed);
	if (cqAt?.[1] !== undefined) return cqAt[1];
	return trimmed.startsWith("@") && trimmed.length > 1 ? trimmed.slice(1).trim() : trimmed;
}

function parseTargetColon(
	raw: string,
): { kind: "private" | "group"; platformConversationId: string; userId?: string } | undefined {
	const match = /^(private|group):([^:]+)(?::([^:]+))?$/u.exec(raw.trim());
	if (!match) return undefined;
	const platformConversationId = match[2]!.trim();
	if (platformConversationId.length === 0) return undefined;
	const userId = match[3]?.trim();
	return {
		kind: match[1] as "private" | "group",
		platformConversationId,
		...(userId !== undefined && userId.length > 0 ? { userId } : {}),
	};
}

function parseAvatarSize(raw: unknown): QqAvatarSize {
	if (raw === undefined || raw === null || raw === "") return DEFAULT_AVATAR_SIZE;
	const numeric =
		typeof raw === "number" ? raw : typeof raw === "string" ? Number(raw.trim()) : NaN;
	if (ALLOWED_AVATAR_SIZES.includes(numeric as QqAvatarSize)) return numeric as QqAvatarSize;
	throw new Error("size must be one of 40, 100, 140, or 640");
}

function resolveAvatarKind(
	input: Record<string, unknown>,
	targetRecord: Record<string, unknown>,
	hasExplicitUser: boolean,
	hasExplicitGroup: boolean,
): QqAvatarKind {
	const rawKind = toRawId(input.kind ?? input.avatarKind ?? input.subjectKind ?? input.targetKind);
	if (rawKind !== undefined) {
		const lower = rawKind.toLowerCase();
		if (lower === "group") return "group";
		if (["user", "member", "private", "friend", "self"].includes(lower)) return "user";
		throw new Error("kind must be 'user' or 'group'");
	}
	if (!hasExplicitUser && hasExplicitGroup) return "group";
	if (!hasExplicitUser && toRawId(targetRecord.kind ?? targetRecord.type) === "group")
		return "group";
	return "user";
}

const isSelfKeyword = (value: string | undefined): boolean => {
	const lower = value?.trim().toLowerCase();
	return lower === "self" || lower === "bot";
};

export function extractAvatarAuditTargetId(
	input: Record<string, unknown>,
	actor: OneBotActionActor,
): string | undefined {
	const targetRecord = asPlainRecord(input.target);
	const colon = typeof input.target === "string" ? parseTargetColon(input.target) : undefined;
	return (
		pickRawId(input, ["userId", "user_id", "qq", "groupId", "group_id"]) ??
		pickRawId(targetRecord, [
			"userId",
			"user_id",
			"qq",
			"groupId",
			"group_id",
			"platformConversationId",
			"id",
		]) ??
		colon?.userId ??
		colon?.platformConversationId ??
		actor.senderPlatformId ??
		actor.platformConversationId
	);
}

async function verifyKnownCrossChatTarget(
	target: OutboundTarget,
	actor: OneBotActionActor,
	deps: Pick<ViewOneBotAvatarDeps, "adapter" | "conversations" | "crossChatDenial" | "isCrossChat">,
): Promise<string | undefined> {
	const { adapter, conversations, crossChatDenial, isCrossChat } = deps;
	if (!isCrossChat(target, actor)) return undefined;
	const denial = await crossChatDenial(target, actor);
	if (denial !== undefined) throw new Error(denial);
	if (conversations !== undefined) {
		const match = (await conversations.list()).find(
			(entry) =>
				entry.kind === target.kind &&
				entry.platformConversationId === target.platformConversationId,
		);
		if (match !== undefined) {
			if (match.muted === true) throw new Error("cross-chat-target-muted");
			return match.title;
		}
	}
	const channel = adapter.channel;
	if (channel !== undefined) {
		try {
			if (target.kind === "group") {
				const found = (await channel.listGroups()).find(
					(group) => group.groupId === target.platformConversationId,
				);
				if (found !== undefined) return found.title;
			} else {
				const found = (await channel.listFriends()).find(
					(friend) => friend.userId === target.platformConversationId,
				);
				if (found !== undefined) return found.title;
			}
		} catch {}
	}
	throw new Error("cross-chat-target-unknown");
}

export async function viewOneBotAvatar(
	deps: ViewOneBotAvatarDeps,
): Promise<ViewedOneBotAvatarResult> {
	const { actor, adapter, input, logger, media, settings } = deps;
	const channel = adapter.channel;
	if (channel === undefined) throw new Error("channel-unavailable");

	const size = parseAvatarSize(input.size);
	const targetRecord = asPlainRecord(input.target);
	const colon = typeof input.target === "string" ? parseTargetColon(input.target) : undefined;
	const targetKind = toRawId(targetRecord.kind ?? targetRecord.type) ?? colon?.kind;

	const rawUserRef =
		pickRawId(input, ["userId", "user_id", "qq"]) ??
		pickRawId(targetRecord, ["userId", "user_id", "qq"]) ??
		colon?.userId ??
		(targetKind === "private"
			? (pickRawId(targetRecord, ["platformConversationId", "id"]) ?? colon?.platformConversationId)
			: undefined);
	const explicitSelf =
		input.self === true ||
		input.self === "true" ||
		isSelfKeyword(rawUserRef) ||
		isSelfKeyword(toRawId(input.kind));
	const cleanedUserRef =
		rawUserRef !== undefined && !isSelfKeyword(rawUserRef)
			? cleanUserReference(rawUserRef)
			: undefined;
	const explicitGroupRef =
		pickRawId(input, ["groupId", "group_id"]) ??
		pickRawId(targetRecord, ["groupId", "group_id"]) ??
		(targetKind === "group"
			? (pickRawId(targetRecord, ["platformConversationId", "id"]) ?? colon?.platformConversationId)
			: undefined);

	const avatarKind = resolveAvatarKind(
		input,
		targetRecord,
		explicitSelf || cleanedUserRef !== undefined,
		explicitGroupRef !== undefined,
	);
	const enforceScope = actor.actorKind === "agent" && actor.platformConversationId !== undefined;
	const channelId = actor.channelId ?? adapter.id;

	let avatarUrl: string;
	let displayName: string | undefined;
	let resolvedGroupId: string | undefined;
	let resolvedUserId: string | undefined;
	let isSelf = false;

	if (avatarKind === "group") {
		const groupId =
			explicitGroupRef ?? (actor.chatKind === "group" ? actor.platformConversationId : undefined);
		if (groupId === undefined) {
			throw new Error("groupId is required when inspecting a group avatar outside a group chat");
		}
		if (!isValidQqNumericId(groupId)) throw new Error("invalid-qq-group-id");
		if (enforceScope) {
			displayName = await verifyKnownCrossChatTarget(
				{ channelId, kind: "group", platformConversationId: groupId },
				actor,
				deps,
			);
		}
		const info = await channel.getGroupInfo(groupId).catch(() => undefined);
		if (info?.groupName !== undefined) displayName = info.groupName;
		resolvedGroupId = groupId;
		avatarUrl = buildQqGroupAvatarUrl(groupId, size);
	} else {
		const configuredBotId =
			settings.botAccountId !== undefined && isValidQqNumericId(settings.botAccountId)
				? settings.botAccountId
				: undefined;
		if (explicitSelf) {
			isSelf = true;
			const login = await channel.getLoginInfo().catch(() => undefined);
			const selfId =
				login?.userId !== undefined && isValidQqNumericId(login.userId)
					? login.userId
					: configuredBotId;
			if (selfId === undefined) throw new Error("bot-account-id-unavailable");
			resolvedUserId = selfId;
			displayName = login?.nickname;
		} else {
			const implicitUser =
				actor.chatKind === "private"
					? (actor.platformConversationId ?? actor.senderPlatformId ?? actor.actorId)
					: (actor.senderPlatformId ?? actor.actorId);
			const userId = cleanedUserRef ?? implicitUser;
			if (userId === undefined) throw new Error("userId is required");
			if (!isValidQqNumericId(userId)) throw new Error("invalid-qq-user-id");
			resolvedUserId = userId;

			const scopeGroupId =
				explicitGroupRef ?? (actor.chatKind === "group" ? actor.platformConversationId : undefined);
			if (configuredBotId !== undefined && userId === configuredBotId) {
				isSelf = true;
				displayName = (await channel.getLoginInfo().catch(() => undefined))?.nickname;
			} else if (enforceScope) {
				if (scopeGroupId !== undefined) {
					if (!isValidQqNumericId(scopeGroupId)) throw new Error("invalid-qq-group-id");
					await verifyKnownCrossChatTarget(
						{ channelId, kind: "group", platformConversationId: scopeGroupId },
						actor,
						deps,
					);
					const isSpeaker =
						scopeGroupId === actor.platformConversationId &&
						actor.chatKind === "group" &&
						userId === actor.senderPlatformId;
					const member = await channel
						.getGroupMemberInfo(scopeGroupId, userId)
						.catch(() => undefined);
					if (member !== undefined) {
						displayName = member.card ?? member.nickname;
					} else if (!isSpeaker) {
						const login = await channel.getLoginInfo().catch(() => undefined);
						if (login?.userId === userId) {
							isSelf = true;
							displayName = login.nickname;
						} else {
							throw new Error(
								"Requested user avatar is outside the current group scope; pass a member of this group or 'self'",
							);
						}
					}
				} else if (actor.chatKind === "private") {
					if (userId !== actor.platformConversationId && userId !== actor.senderPlatformId) {
						const login = await channel.getLoginInfo().catch(() => undefined);
						if (login?.userId === userId) {
							isSelf = true;
							displayName = login.nickname;
						} else {
							displayName = await verifyKnownCrossChatTarget(
								{ channelId, kind: "private", platformConversationId: userId },
								actor,
								deps,
							);
						}
					}
				}
			} else if (scopeGroupId !== undefined && isValidQqNumericId(scopeGroupId)) {
				const member = await channel
					.getGroupMemberInfo(scopeGroupId, userId)
					.catch(() => undefined);
				displayName = member?.card ?? member?.nickname;
			}
			if (displayName === undefined && !isSelf) {
				const stranger = await channel.getStrangerInfo(resolvedUserId).catch(() => undefined);
				displayName = stranger?.nickname;
			}
		}
		avatarUrl = buildQqUserAvatarUrl(resolvedUserId, size);
	}

	const metadata: Record<string, unknown> = {
		avatarKind,
		avatarSize: size,
		...(actor.conversationId === undefined
			? {}
			: { conversationId: actor.conversationId, conversationIds: [actor.conversationId] }),
		...(displayName === undefined ? {} : { displayName }),
		...(resolvedGroupId === undefined ? {} : { groupId: resolvedGroupId }),
		...(resolvedUserId === undefined ? {} : { userId: resolvedUserId }),
	};

	let bytes: Uint8Array | undefined;
	let mimeType: string | undefined;
	let storedRecord: PluginMediaRecord | undefined;
	let hostFetchError: string | undefined;

	const avatarOrigin = {
		conversationId: actor.conversationId,
		origin: "avatar" as const,
		parameters: {
			avatarKind,
			avatarSize: size,
			...(resolvedGroupId === undefined ? {} : { groupId: resolvedGroupId }),
			...(resolvedUserId === undefined ? {} : { userId: resolvedUserId }),
		},
	};
	if (media?.storeFromUrl !== undefined) {
		try {
			storedRecord = await media.storeFromUrl(avatarUrl, {
				kind: "image",
				metadata,
				origin: avatarOrigin,
				source: "generated",
			});
			bytes = await media.readBytes(storedRecord.id);
			mimeType = storedRecord.mimeType;
		} catch (error) {
			hostFetchError = error instanceof Error ? error.message : String(error);
			logger.warn("host avatar URL fetch failed; falling back to NapCat get_image", {
				avatarKind,
				error: hostFetchError,
			});
			storedRecord = undefined;
			bytes = undefined;
		}
	}

	if (bytes === undefined) {
		// NapCat usually cannot resolve a URL here, so its error must not replace the real cause.
		const fallbackBytes = await channel
			.fetchMedia({ sourceUrl: avatarUrl, type: "image" })
			.catch((error: unknown) => {
				if (hostFetchError === undefined) throw error;
				return undefined;
			});
		if (fallbackBytes !== undefined && fallbackBytes.byteLength > 0) {
			if (fallbackBytes.byteLength > MAX_VIEW_IMAGE_BYTES) {
				throw new Error("Avatar image exceeds the viewAvatar size cap");
			}
			const sniffed = sniffAvatarMime(fallbackBytes);
			bytes = fallbackBytes;
			mimeType = sniffed;
			if (media !== undefined) {
				try {
					storedRecord = await media.store({
						bytes: fallbackBytes,
						kind: "image",
						metadata,
						mimeType: sniffed,
						origin: avatarOrigin,
						source: "generated",
					});
					mimeType = storedRecord.mimeType || sniffed;
				} catch (error) {
					logger.warn("avatar bytes could not be persisted in MediaService", {
						avatarKind,
						error: error instanceof Error ? error.message : String(error),
					});
				}
			}
		}
	}

	if (bytes === undefined || bytes.byteLength === 0) {
		const cause = hostFetchError === undefined ? "" : `: ${hostFetchError}`;
		throw new Error(`QQ avatar could not be fetched from qlogo CDN or NapCat${cause}`);
	}
	if (bytes.byteLength > MAX_VIEW_IMAGE_BYTES) {
		throw new Error("Avatar image exceeds the viewAvatar size cap");
	}

	return {
		avatarKind,
		data: Buffer.from(bytes).toString("base64"),
		...(displayName === undefined ? {} : { displayName }),
		...(resolvedGroupId === undefined ? {} : { groupId: resolvedGroupId }),
		...(isSelf ? { isSelf: true } : {}),
		...(storedRecord === undefined
			? {}
			: { mediaId: storedRecord.id, sha256: storedRecord.sha256 }),
		mimeType: mimeType ?? sniffAvatarMime(bytes),
		size,
		sizeBytes: bytes.byteLength,
		...(resolvedUserId === undefined ? {} : { userId: resolvedUserId }),
	};
}
