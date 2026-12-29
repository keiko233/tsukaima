import { and, desc, eq } from "drizzle-orm";
import type { ScheduleSummary } from "@tsukaima/contracts";
import { chatObjects, conversations, type TsukaimaDatabase } from "@tsukaima/db";
import type { ConversationRouter } from "./conversation-router.ts";
import { ADMIN_CHAT_SCHEDULE_SOURCE, type SchedulePrincipal } from "./schedule-service.ts";
import type { SessionMessagingService } from "./session-messaging.ts";

export interface ExternalScheduleTarget {
	readonly channelId?: string | undefined;
	readonly kind: "private" | "group";
	readonly platformConversationId: string;
}

export type ResolveExternalScheduleSession = (
	target: ExternalScheduleTarget,
	defaultChannelId: string | undefined,
	options: { readonly createIfMissing: boolean },
) => Promise<string | undefined>;

export type SessionRow = Awaited<ReturnType<SessionMessagingService["session"]>>;

export type ScheduleAccessMode = "read" | "update" | "cancel";

/** Authorization failure mapped to `result: "denied"` in schedule-tool audit entries. */
export class ScheduleToolDeniedError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "ScheduleToolDeniedError";
	}
}

export const scheduleTargetParameter = {
	additionalProperties: false,
	description:
		"Optional external chat target ({ kind: 'private' | 'group', platformConversationId, channelId? }). Defaults to the current session; targeting another conversation requires a verified administrator.",
	properties: {
		channelId: {
			description: "Optional channel id; defaults to the current chat's channel when omitted.",
			type: "string",
		},
		kind: { enum: ["private", "group"], type: "string" },
		platformConversationId: {
			description: "Platform user id (for private chat) or group id (for group chat).",
			type: "string",
		},
	},
	required: ["kind", "platformConversationId"],
	type: "object",
};

function nonEmptyString(value: unknown): string | undefined {
	return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

export function parseExternalScheduleTarget(value: unknown): ExternalScheduleTarget | undefined {
	if (value === undefined) return undefined;
	if (typeof value !== "object" || value === null || Array.isArray(value)) {
		throw new Error("target must be an object with kind and platformConversationId");
	}
	const input = value as Record<string, unknown>;
	const kind = input.kind;
	if (kind !== "private" && kind !== "group") {
		throw new Error("target.kind must be 'private' or 'group'");
	}
	const platformConversationId = nonEmptyString(input.platformConversationId);
	if (platformConversationId === undefined) {
		throw new Error("target.platformConversationId is required");
	}
	const channelId = nonEmptyString(input.channelId);
	return {
		...(channelId === undefined ? {} : { channelId }),
		kind,
		platformConversationId,
	};
}

export function isSameExternalTarget(current: SessionRow, target: ExternalScheduleTarget): boolean {
	return (
		current.chat.kind === target.kind &&
		current.chat.platformConversationId === target.platformConversationId &&
		(target.channelId === undefined || target.channelId === current.chat.channelId)
	);
}

export function assertAdminCanAccessSession(
	principal: SchedulePrincipal,
	current: SessionRow,
	target: SessionRow,
): void {
	if (
		target.session.kind === "task" ||
		target.session.kind === "plugin" ||
		target.session.kind === "goal"
	) {
		throw new Error("Schedules cannot target task, plugin, or goal sessions");
	}
	if (principal.kind === "webui") return;
	if (target.chat.kind !== "private" && target.chat.kind !== "group") {
		throw new ScheduleToolDeniedError(
			"cross_surface_denied: IM administrators may only target private or group chats",
		);
	}
	if (
		current.chat.channelId !== null &&
		target.chat.channelId !== null &&
		current.chat.channelId !== target.chat.channelId
	) {
		throw new ScheduleToolDeniedError(
			"cross_channel_denied: IM administrators may only target chats on the same channel",
		);
	}
}

export function canAccessScheduleRecord(input: {
	readonly detail: Pick<ScheduleSummary, "ownerKind" | "source"> & { readonly ownerId: string };
	readonly mode: ScheduleAccessMode;
	readonly principal: SchedulePrincipal | undefined;
}): boolean {
	const { detail, mode, principal } = input;
	if (detail.ownerKind === "agent") return true;
	if (principal?.kind === "webui") return true;
	if (
		principal?.kind === "im" &&
		detail.source === ADMIN_CHAT_SCHEDULE_SOURCE &&
		principal.id === detail.ownerId
	) {
		return true;
	}
	// Let a verified IM administrator inspect or cancel a WebUI-created schedule in an
	// accessible IM chat, while still denying updates that would edit a webui-admin prompt.
	return (
		principal?.kind === "im" &&
		(mode === "read" || mode === "cancel") &&
		detail.source === "webui" &&
		detail.ownerId === "webui-admin"
	);
}

export async function resolveExternalScheduleSession(input: {
	readonly createIfMissing: boolean;
	readonly database: TsukaimaDatabase | undefined;
	readonly defaultChannelId: string | undefined;
	readonly router: Pick<ConversationRouter, "resolveSession">;
	readonly target: ExternalScheduleTarget;
}): Promise<string | undefined> {
	const database = input.database;
	if (database === undefined) throw new Error("Domain database is not ready");
	const { kind, platformConversationId } = input.target;
	let channelId = input.target.channelId?.trim();
	if (channelId === undefined || channelId.length === 0) {
		channelId = input.defaultChannelId?.trim();
	}
	if (channelId === undefined || channelId.length === 0) {
		const matches = await database
			.select({ channelId: chatObjects.channelId })
			.from(chatObjects)
			.where(
				and(
					eq(chatObjects.kind, kind),
					eq(chatObjects.platformConversationId, platformConversationId),
					eq(chatObjects.status, "active"),
				),
			)
			.limit(2);
		const channelIds = [
			...new Set(
				matches
					.map((row) => row.channelId?.trim())
					.filter((value): value is string => value !== undefined && value.length > 0),
			),
		];
		const uniqueChannelId = channelIds.length === 1 ? channelIds[0] : undefined;
		if (uniqueChannelId !== undefined) {
			channelId = uniqueChannelId;
		} else if (channelIds.length > 1) {
			throw new Error("target.channelId is required (multiple channels matched)");
		} else {
			if (!input.createIfMissing) return undefined;
			throw new Error(
				"target.channelId is required when targeting a new external chat outside a channel session",
			);
		}
	}
	const resolvedChannelId = channelId;
	const [existingChat] = await database
		.select({ id: chatObjects.id, status: chatObjects.status })
		.from(chatObjects)
		.where(
			and(
				eq(chatObjects.channelId, resolvedChannelId),
				eq(chatObjects.kind, kind),
				eq(chatObjects.platformConversationId, platformConversationId),
			),
		)
		.limit(1);
	if (existingChat !== undefined && existingChat.status !== "active") {
		throw new Error("Target chat is archived");
	}
	if (!input.createIfMissing) {
		if (existingChat === undefined) return undefined;
		const [receiving] = await database
			.select({ id: conversations.id })
			.from(conversations)
			.where(
				and(eq(conversations.chatObjectId, existingChat.id), eq(conversations.status, "active")),
			)
			.orderBy(desc(conversations.isReceiving), desc(conversations.updatedAt))
			.limit(1);
		return receiving?.id;
	}
	const resolved = await input.router.resolveSession(
		{
			channelId: resolvedChannelId,
			conversationKey:
				kind === "group"
					? { groupId: platformConversationId, kind: "group" }
					: { kind: "private", peerId: platformConversationId },
		},
		kind === "group" ? `Group ${platformConversationId}` : platformConversationId,
	);
	return resolved.sessionId;
}

export async function resolveScheduleTargetSession(input: {
	readonly adminPrincipal:
		| ((conversationId: string) => Promise<SchedulePrincipal | undefined>)
		| undefined;
	readonly conversationId: string;
	readonly createIfMissing: boolean;
	readonly currentSession: SessionRow;
	readonly currentSessionId: string;
	readonly messaging: SessionMessagingService;
	readonly resolveExternalSession: ResolveExternalScheduleSession | undefined;
	readonly target: ExternalScheduleTarget | undefined;
	readonly targetSessionId: string | undefined;
}): Promise<{
	readonly crossSession: boolean;
	readonly principal: SchedulePrincipal | undefined;
	readonly session: SessionRow | undefined;
	readonly sessionId: string | undefined;
}> {
	const { currentSession, currentSessionId, target, targetSessionId } = input;
	if (targetSessionId !== undefined && target !== undefined) {
		throw new Error("Provide either targetSessionId or target, not both");
	}
	if (targetSessionId === undefined && target === undefined) {
		return {
			crossSession: false,
			principal: undefined,
			session: currentSession,
			sessionId: currentSessionId,
		};
	}
	if (targetSessionId !== undefined) {
		if (targetSessionId === currentSessionId) {
			return {
				crossSession: false,
				principal: undefined,
				session: currentSession,
				sessionId: currentSessionId,
			};
		}
		const principal = await input.adminPrincipal?.(input.conversationId);
		if (principal === undefined) {
			throw new ScheduleToolDeniedError(
				"admin_required: cross-session schedule access requires a verified administrator",
			);
		}
		const targetSession = await input.messaging.session(targetSessionId);
		assertAdminCanAccessSession(principal, currentSession, targetSession);
		return {
			crossSession: true,
			principal,
			session: targetSession,
			sessionId: targetSession.session.id,
		};
	}
	const externalTarget = target!;
	if (isSameExternalTarget(currentSession, externalTarget)) {
		return {
			crossSession: false,
			principal: undefined,
			session: currentSession,
			sessionId: currentSessionId,
		};
	}
	const principal = await input.adminPrincipal?.(input.conversationId);
	if (principal === undefined) {
		throw new ScheduleToolDeniedError(
			"admin_required: cross-session schedule access requires a verified administrator",
		);
	}
	if (
		principal.kind === "im" &&
		externalTarget.channelId !== undefined &&
		currentSession.chat.channelId !== null &&
		externalTarget.channelId !== currentSession.chat.channelId
	) {
		throw new ScheduleToolDeniedError(
			"cross_channel_denied: IM administrators may only target chats on the same channel",
		);
	}
	if (input.resolveExternalSession === undefined) {
		throw new Error("External target resolution is unavailable");
	}
	const resolvedSessionId = await input.resolveExternalSession(
		externalTarget,
		currentSession.chat.channelId ?? undefined,
		{ createIfMissing: input.createIfMissing },
	);
	if (resolvedSessionId === undefined) {
		return {
			crossSession: true,
			principal,
			session: undefined,
			sessionId: undefined,
		};
	}
	const targetSession = await input.messaging.session(resolvedSessionId);
	assertAdminCanAccessSession(principal, currentSession, targetSession);
	return {
		crossSession: true,
		principal,
		session: targetSession,
		sessionId: targetSession.session.id,
	};
}
