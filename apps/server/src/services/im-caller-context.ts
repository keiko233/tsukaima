import { and, desc, eq, or, sql } from "drizzle-orm";
import {
	chatObjects,
	conversations as conversationsTable,
	messages as messagesTable,
	workspaceSessions as workspaceSessionsTable,
	type TsukaimaDatabase,
} from "@tsukaima/db";
import type { PluginSettingsStore } from "./plugin-settings.ts";

export interface ImCallerContextOverrides {
	readonly channelId?: string | undefined;
	readonly chatKind?: string | undefined;
	readonly isAdmin?: boolean | undefined;
	readonly platformConversationId?: string | undefined;
	readonly role?: string | undefined;
	readonly senderPlatformId?: string | undefined;
	/**
	 * Host-bound sender of the active turn. When present it is authoritative: the resolver
	 * never falls back to "latest ambient inbound message", which a group member could change
	 * between turn admission and tool execution. `null` means the turn has no human sender
	 * (for example a proactive background turn) and admin status must fail closed.
	 */
	readonly turnBoundSender?: string | null | undefined;
	readonly userId?: string | undefined;
}

export interface ResolvedImCallerContext {
	readonly channelId?: string;
	readonly chatKind?: string;
	readonly domainConversationId?: string;
	readonly isAdmin?: boolean;
	readonly platformConversationId?: string;
	readonly role?: string;
	readonly senderPlatformId?: string;
	readonly userId?: string;
	readonly workspaceKind?: string;
}

export interface ResolveImCallerContextInput {
	readonly conversationId: string | undefined;
	readonly database: TsukaimaDatabase | undefined;
	readonly overrides?: ImCallerContextOverrides;
	readonly settings: PluginSettingsStore;
}

export interface OneBotAdminConfig {
	readonly adminUsers: readonly string[];
	readonly channelId: string;
}

const DEFAULT_ONEBOT_CHANNEL_ID = "onebot";

/**
 * Synthetic external sender ids bound to host-generated system turns. They are not human
 * identities and must never be treated as an identified IM sender.
 */
export const SYSTEM_NOTIFICATION_SENDER_ID = "tsukaima-system";
export const SCHEDULER_SYSTEM_SENDER_ID = "tsukaima-scheduler";

export function isHostSystemSender(sender: string | null | undefined): boolean {
	return sender === SYSTEM_NOTIFICATION_SENDER_ID || sender === SCHEDULER_SYSTEM_SENDER_ID;
}

export function extractOneBotAdminUsers(settings: unknown): string[] {
	const rawAdmins = (settings as { adminUsers?: unknown } | undefined)?.adminUsers;
	if (!Array.isArray(rawAdmins)) return [];
	return [
		...new Set(
			rawAdmins
				.filter((entry): entry is string => typeof entry === "string")
				.map((entry) => entry.trim())
				.filter((entry) => entry.length > 0),
		),
	];
}

/**
 * Read normalized OneBot administrator user IDs and channel id when `onebot-napcat` is enabled.
 * Returns an empty `adminUsers` list when the plugin is disabled or unconfigured.
 */
export async function readOneBotAdminConfig(
	settings: PluginSettingsStore,
): Promise<OneBotAdminConfig> {
	try {
		if (!(await settings.isEnabled("onebot-napcat"))) {
			return { adminUsers: [], channelId: DEFAULT_ONEBOT_CHANNEL_ID };
		}
		const onebotSettings = await settings.read("onebot-napcat");
		const rawChannelId = (onebotSettings as { channelId?: unknown } | undefined)?.channelId;
		const channelId =
			typeof rawChannelId === "string" && rawChannelId.trim().length > 0
				? rawChannelId.trim()
				: DEFAULT_ONEBOT_CHANNEL_ID;
		return {
			adminUsers: extractOneBotAdminUsers(onebotSettings),
			channelId,
		};
	} catch {
		return { adminUsers: [], channelId: DEFAULT_ONEBOT_CHANNEL_ID };
	}
}

/**
 * Shared fail-closed caller and trusted-admin resolver used by both `PluginHost` and
 * `workspace-tools` so IM authorization never drifts between plugin tools and host tools.
 *
 * The caller identity comes from the latest persisted inbound message (rowid is the final
 * tiebreaker for same-millisecond turns), never from a client-supplied override. A missing row,
 * unreadable settings, or malformed admin list leaves `isAdmin` undefined so callers fail closed.
 */
export async function resolveImCallerContext(
	input: ResolveImCallerContextInput,
): Promise<ResolvedImCallerContext> {
	const overrides = input.overrides ?? {};
	const conversation = input.conversationId;
	let resolvedChannelId =
		overrides.channelId ??
		(conversation !== undefined && conversation.includes(":")
			? (conversation.split(":")[0] ?? "")
			: undefined);
	let resolvedDomainConversationId: string | undefined;
	let resolvedPlatformConversationId = overrides.platformConversationId;
	let resolvedChatKind = overrides.chatKind;
	let resolvedSenderPlatformId = overrides.senderPlatformId;
	let resolvedUserId = overrides.userId;
	let resolvedWorkspaceKind: string | undefined;
	const turnBoundSender = overrides.turnBoundSender;
	const senderIsTurnBound = turnBoundSender !== undefined;
	if (senderIsTurnBound) {
		if (isHostSystemSender(turnBoundSender)) {
			// Host system turns have no human sender. Keep the turn bound so private chats do not
			// fall back to the peer id, but leave the identified sender empty.
			resolvedSenderPlatformId = undefined;
			resolvedUserId = undefined;
		} else {
			resolvedSenderPlatformId = turnBoundSender ?? undefined;
			resolvedUserId = turnBoundSender ?? undefined;
		}
	}
	let resolvedIsAdmin = overrides.isAdmin;
	let resolvedRole = overrides.role;

	const database = input.database;
	if (conversation !== undefined && database !== undefined) {
		try {
			const [row] = await database
				.select({
					chat: chatObjects,
					conversation: conversationsTable,
					workspaceKind: workspaceSessionsTable.workspaceKind,
				})
				.from(conversationsTable)
				.leftJoin(chatObjects, eq(chatObjects.id, conversationsTable.chatObjectId))
				.leftJoin(workspaceSessionsTable, eq(workspaceSessionsTable.id, conversationsTable.id))
				.where(
					or(
						eq(conversationsTable.durableConversationId, conversation),
						eq(conversationsTable.id, conversation),
					),
				)
				.limit(1);
			if (row !== undefined) {
				resolvedDomainConversationId = row.conversation.id;
				resolvedWorkspaceKind = row.workspaceKind ?? undefined;
				resolvedChannelId = row.conversation.channelId ?? row.chat?.channelId ?? resolvedChannelId;
				resolvedChatKind = resolvedChatKind ?? row.chat?.kind ?? row.conversation.kind;
				resolvedPlatformConversationId =
					resolvedPlatformConversationId ??
					row.conversation.platformConversationId ??
					row.chat?.platformConversationId ??
					undefined;
				if (resolvedUserId === undefined || resolvedSenderPlatformId === undefined) {
					if (!senderIsTurnBound && row.conversation.kind === "private") {
						const privatePeerId =
							row.conversation.platformConversationId ??
							row.chat?.platformConversationId ??
							undefined;
						resolvedUserId = resolvedUserId ?? privatePeerId;
						resolvedSenderPlatformId = resolvedSenderPlatformId ?? privatePeerId;
					}
					// A group turn with a known (or deliberately absent) turn sender must never fall
					// back to the latest persisted inbound row: that is the TOCTOU an ambient admin
					// message exploits after a non-admin triggered the turn.
					if (
						!senderIsTurnBound &&
						(resolvedUserId === undefined || resolvedSenderPlatformId === undefined)
					) {
						const [latestInbound] = await database
							.select({ senderExternalId: messagesTable.senderExternalId })
							.from(messagesTable)
							.where(
								and(
									eq(messagesTable.conversationId, row.conversation.id),
									eq(messagesTable.direction, "inbound"),
								),
							)
							.orderBy(
								desc(messagesTable.occurredAt),
								desc(messagesTable.ingestedAt),
								desc(sql`${messagesTable}.rowid`),
							)
							.limit(1);
						if (
							typeof latestInbound?.senderExternalId === "string" &&
							latestInbound.senderExternalId.trim().length > 0
						) {
							const trimmedSender = latestInbound.senderExternalId.trim();
							resolvedUserId = resolvedUserId ?? trimmedSender;
							resolvedSenderPlatformId = resolvedSenderPlatformId ?? trimmedSender;
						}
					}
				}
			}
		} catch {}
	}

	// WebUI and coding workspaces are authenticated administrator surfaces. Sandbox and
	// maintenance workspaces are deliberately not: any admin-gated tool must fail even when
	// their caller row is a workspace conversation. IM kinds still require an explicit trusted
	// sender below. An explicit `isAdmin: false` override wins.
	if (resolvedChatKind === "webui") {
		if (resolvedIsAdmin === undefined) resolvedIsAdmin = true;
		if (resolvedIsAdmin) resolvedRole = resolvedRole ?? "admin";
	} else if (resolvedChatKind === "workspace") {
		if (resolvedWorkspaceKind === "coding") {
			if (resolvedIsAdmin === undefined) resolvedIsAdmin = true;
			if (resolvedIsAdmin) resolvedRole = resolvedRole ?? "admin";
		} else if (resolvedWorkspaceKind === "sandbox" || resolvedWorkspaceKind === "maintenance") {
			resolvedIsAdmin = false;
			resolvedRole = undefined;
		} else {
			// Unknown workspace kinds fail closed as well.
			resolvedIsAdmin = false;
			resolvedRole = undefined;
		}
	}

	// Trusted-admin membership applies to IM conversations only. `task`, `plugin`, and unknown
	// kinds stay fail-closed even when the bound sender happens to be an IM administrator.
	const adminEligible = resolvedChatKind === "private" || resolvedChatKind === "group";
	if (adminEligible && resolvedIsAdmin === undefined && resolvedUserId !== undefined) {
		try {
			const onebotSettings = await input.settings.read("onebot-napcat");
			const adminUsers = extractOneBotAdminUsers(onebotSettings);
			if (adminUsers.includes(resolvedUserId)) {
				resolvedIsAdmin = true;
				resolvedRole = resolvedRole ?? "admin";
			}
		} catch {}
	}

	return {
		...(resolvedChannelId === undefined || resolvedChannelId.length === 0
			? {}
			: { channelId: resolvedChannelId }),
		...(resolvedChatKind === undefined ? {} : { chatKind: resolvedChatKind }),
		...(resolvedDomainConversationId === undefined
			? {}
			: { domainConversationId: resolvedDomainConversationId }),
		...(resolvedIsAdmin === undefined ? {} : { isAdmin: resolvedIsAdmin }),
		...(resolvedPlatformConversationId === undefined
			? {}
			: { platformConversationId: resolvedPlatformConversationId }),
		...(resolvedRole === undefined ? {} : { role: resolvedRole }),
		...(resolvedSenderPlatformId === undefined
			? {}
			: { senderPlatformId: resolvedSenderPlatformId }),
		...(resolvedUserId === undefined ? {} : { userId: resolvedUserId }),
		...(resolvedWorkspaceKind === undefined ? {} : { workspaceKind: resolvedWorkspaceKind }),
	};
}
