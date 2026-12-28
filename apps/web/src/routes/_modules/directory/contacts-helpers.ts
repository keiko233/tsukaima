import {
	USER_TRUST_LEVELS,
	type GroupSummary,
	type RequestRow,
	type UserSummary,
	type UserTrustLevel,
} from "@tsukaima/contracts";
import type { StatusKey } from "@tsukaima/ui";
import { statusFromContactRequest } from "@/lib/status";
import { m } from "@/paraglide/messages";
import { formatDateTime, formatTimestamp } from "../lib/format";

export interface ContactHistoryEntry {
	readonly id: string;
	readonly state: StatusKey;
	readonly title: string;
	readonly timestamp: string;
	readonly metaLabel: string;
	readonly metaFull: string;
	readonly detail?: string;
}

export type ContactsFilter = "all" | "people" | "groups";

export const CONTACTS_MEMBER_PAGE_SIZE = 100;
export const CONTACTS_USER_TRUST_LEVELS = USER_TRUST_LEVELS;

export function parseContactsFilter(raw: unknown): ContactsFilter {
	if (raw === "people" || raw === "groups") return raw;
	return "all";
}

export function resolveUserDisplayName(
	user: Pick<UserSummary, "displayName" | "preferredName">,
): string {
	const preferred = user.preferredName?.trim();
	return preferred && preferred.length > 0 ? preferred : user.displayName;
}

export function resolveUserIdentityLine(user: Pick<UserSummary, "id" | "identities">): string {
	const first = user.identities[0];
	if (first === undefined) return user.id;
	return `${first.platform} ${first.externalId}`;
}

export function userKindTagLabel(kind: UserSummary["kind"]): string | null {
	if (kind === "bot") return m.contacts_tag_bot();
	if (kind === "system") return m.contacts_tag_system();
	return null;
}

export function resolveRequestDisplayName(
	request: Pick<RequestRow, "requesterDisplayName" | "requesterExternalId">,
): string {
	const name = request.requesterDisplayName?.trim();
	return name && name.length > 0 ? name : request.requesterExternalId;
}

export function resolveRequestGroupTitle(
	request: Pick<RequestRow, "groupExternalId">,
	groups: readonly Pick<GroupSummary, "platformConversationId" | "title">[],
): string | null {
	const externalId = request.groupExternalId;
	if (!externalId) return null;
	const match = groups.find((group) => group.platformConversationId === externalId);
	return match?.title ?? externalId;
}

export function requestKindLine(
	request: Pick<RequestRow, "kind" | "groupExternalId">,
	groups: readonly Pick<GroupSummary, "platformConversationId" | "title">[],
): string {
	if (request.kind === "friend") return m.contacts_kind_friend();
	const group = resolveRequestGroupTitle(request, groups);
	if (request.kind === "group-add") {
		return group ? m.contacts_kind_group_add({ group }) : m.contacts_kind_group_add_plain();
	}
	return group ? m.contacts_kind_group_invite({ group }) : m.contacts_kind_group_invite_plain();
}

export function memberCountLabel(count: number): string {
	return count === 1
		? m.contacts_member_count_one({ count })
		: m.contacts_member_count_other({ count });
}

export function sessionCountLabel(count: number): string {
	return count === 1
		? m.contacts_session_count_one({ count })
		: m.contacts_session_count_other({ count });
}

export function groupMetaLine(memberCount: number, sessionCount: number): string {
	return m.contacts_group_meta({
		members: memberCountLabel(memberCount),
		sessions: sessionCountLabel(sessionCount),
	});
}

export function memoryCountLabel(count: number): string {
	return count === 1
		? m.contacts_memory_count_one({ count })
		: m.contacts_memory_count_other({ count });
}

export function normalizeTrustLevel(raw: string): UserTrustLevel {
	if (raw === "normal" || raw === "trusted" || raw === "restricted" || raw === "blocked") {
		return raw;
	}
	return "normal";
}

export function trustLevelLabel(level: UserTrustLevel): string {
	switch (level) {
		case "normal":
			return m.contacts_trust_normal();
		case "trusted":
			return m.contacts_trust_trusted();
		case "restricted":
			return m.contacts_trust_restricted();
		case "blocked":
			return m.contacts_trust_blocked();
	}
}

export function requestOutcomeLabel(status: RequestRow["status"]): string {
	const presentation = statusFromContactRequest(status);
	if (presentation.label !== undefined) return presentation.label;
	switch (status) {
		case "pending":
			return m.request_pending();
		case "approved":
			return m.request_approved();
		case "failed":
			return m.request_failed();
		case "uncertain":
			return m.request_uncertain();
		default:
			return m.request_rejected();
	}
}

export function matchesUserSearch(user: UserSummary, rawQuery: string): boolean {
	const query = rawQuery.trim().toLowerCase();
	if (query.length === 0) return true;
	return (
		user.id.toLowerCase().includes(query) ||
		user.displayName.toLowerCase().includes(query) ||
		(user.preferredName?.toLowerCase().includes(query) ?? false) ||
		user.identities.some(
			(identity) =>
				identity.externalId.toLowerCase().includes(query) ||
				identity.platform.toLowerCase().includes(query) ||
				(identity.displayName?.toLowerCase().includes(query) ?? false),
		)
	);
}

export function matchesGroupSearch(group: GroupSummary, rawQuery: string): boolean {
	const query = rawQuery.trim().toLowerCase();
	if (query.length === 0) return true;
	return (
		group.id.toLowerCase().includes(query) ||
		group.title.toLowerCase().includes(query) ||
		(group.platformConversationId?.toLowerCase().includes(query) ?? false)
	);
}

export function matchesRequestSearch(
	request: RequestRow,
	groups: readonly Pick<GroupSummary, "platformConversationId" | "title">[],
	rawQuery: string,
): boolean {
	const query = rawQuery.trim().toLowerCase();
	if (query.length === 0) return true;
	const groupTitle = resolveRequestGroupTitle(request, groups);
	return (
		request.requesterExternalId.toLowerCase().includes(query) ||
		(request.requesterDisplayName?.toLowerCase().includes(query) ?? false) ||
		(request.groupExternalId?.toLowerCase().includes(query) ?? false) ||
		(groupTitle?.toLowerCase().includes(query) ?? false) ||
		(request.comment?.toLowerCase().includes(query) ?? false)
	);
}

export function findMatchingUser(
	users: readonly UserSummary[],
	requesterExternalId: string,
): UserSummary | undefined {
	return users.find((user) =>
		user.identities.some((identity) => identity.externalId === requesterExternalId),
	);
}

export function isRequestChannelConnected(
	channels: readonly { readonly id: string; readonly connected: boolean }[] | undefined,
	channelId: string,
): boolean {
	if (channels === undefined) return false;
	return channels.find((channel) => channel.id === channelId)?.connected === true;
}

export function resolveChannelDisplayName(
	channelId: string,
	channels:
		| readonly {
				readonly id: string;
				readonly kind?: string;
				readonly displayName?: string;
		  }[]
		| undefined,
): string {
	const match = channels?.find((channel) => channel.id === channelId);
	const explicit = match?.displayName?.trim();
	if (explicit && explicit.length > 0) return explicit;
	const kind = match?.kind?.trim().toLowerCase() ?? "";
	if (kind.startsWith("onebot")) return "OneBot / NapCat";
	if (kind.startsWith("telegram")) return "Telegram";
	if (kind.startsWith("discord")) return "Discord";
	if (kind.startsWith("slack")) return "Slack";
	if (kind.startsWith("webui")) return "WebUI";
	return m.contacts_channel_fallback();
}

export function groupMemberRoleLabel(role: string): string {
	const normalized = role.trim().toLowerCase();
	if (normalized === "owner") return m.contacts_role_owner();
	if (normalized === "admin" || normalized === "administrator") return m.contacts_role_admin();
	if (normalized === "member") return m.contacts_role_member();
	return normalized.length > 0 ? role : m.contacts_empty_value();
}

export function groupSessionStatusLabel(status: string): string {
	const normalized = status.trim().toLowerCase();
	if (normalized === "active") return m.contacts_session_status_active();
	if (normalized === "archived") return m.contacts_session_status_archived();
	return status;
}

function receivedHistoryTitle(
	request: RequestRow,
	groups: readonly Pick<GroupSummary, "platformConversationId" | "title">[],
): string {
	if (request.kind === "friend") return m.contacts_history_received_friend();
	const group = resolveRequestGroupTitle(request, groups);
	if (request.kind === "group-add") {
		return group
			? m.contacts_history_received_group_add({ group })
			: m.contacts_history_received_group_add_plain();
	}
	return group
		? m.contacts_history_received_group_invite({ group })
		: m.contacts_history_received_group_invite_plain();
}

function resolvedHistoryTitle(
	request: RequestRow,
	groups: readonly Pick<GroupSummary, "platformConversationId" | "title">[],
): string {
	if (request.status === "failed") return m.contacts_history_resolved_failed();
	if (request.status === "uncertain") return m.contacts_history_resolved_uncertain();
	const group = resolveRequestGroupTitle(request, groups);
	if (request.status === "approved") {
		if (request.kind === "friend") return m.contacts_history_resolved_approved_friend();
		if (request.kind === "group-add") {
			return group
				? m.contacts_history_resolved_approved_group_add({ group })
				: m.contacts_history_resolved_approved_group_add_plain();
		}
		return group
			? m.contacts_history_resolved_approved_group_invite({ group })
			: m.contacts_history_resolved_approved_group_invite_plain();
	}
	if (request.kind === "friend") return m.contacts_history_resolved_rejected_friend();
	if (request.kind === "group-add") {
		return group
			? m.contacts_history_resolved_rejected_group_add({ group })
			: m.contacts_history_resolved_rejected_group_add_plain();
	}
	return group
		? m.contacts_history_resolved_rejected_group_invite({ group })
		: m.contacts_history_resolved_rejected_group_invite_plain();
}

function toTimestampMs(iso: string): number {
	const parsed = Date.parse(iso);
	return Number.isFinite(parsed) ? parsed : 0;
}

export function buildRequestHistoryEntries(
	requests: readonly RequestRow[],
	groups: readonly Pick<GroupSummary, "platformConversationId" | "title">[],
	formatMeta: (iso: string) => { readonly label: string; readonly full: string } = (iso) => ({
		label: formatTimestamp(iso),
		full: formatDateTime(iso),
	}),
): ContactHistoryEntry[] {
	const events: { readonly sortMs: number; readonly entry: ContactHistoryEntry }[] = [];

	for (const request of requests) {
		const isResolved = request.status !== "pending";
		if (isResolved) {
			const resolvedIso = request.resolvedAt ?? request.updatedAt;
			const resolvedMeta = formatMeta(resolvedIso);
			const statusPresentation = statusFromContactRequest(request.status);
			const detail =
				request.status === "failed"
					? (request.errorMessage ?? request.resolutionReason)
					: request.resolutionReason;
			events.push({
				sortMs: toTimestampMs(resolvedIso) + 1,
				entry: {
					id: `${request.id}:resolved`,
					state: statusPresentation.state,
					title: resolvedHistoryTitle(request, groups),
					timestamp: resolvedIso,
					metaLabel: resolvedMeta.label,
					metaFull: resolvedMeta.full,
					...(detail ? { detail } : {}),
				},
			});
		}

		const receivedMeta = formatMeta(request.createdAt);
		events.push({
			sortMs: toTimestampMs(request.createdAt),
			entry: {
				id: `${request.id}:received`,
				state: request.status === "pending" ? "wait" : "queue",
				title: receivedHistoryTitle(request, groups),
				timestamp: request.createdAt,
				metaLabel: receivedMeta.label,
				metaFull: receivedMeta.full,
			},
		});
	}

	events.sort((a, b) => b.sortMs - a.sortMs);
	return events.map((item) => item.entry);
}

export function paginateMembers<T>(
	members: readonly T[],
	page: number,
	pageSize: number = CONTACTS_MEMBER_PAGE_SIZE,
): {
	readonly page: number;
	readonly pageCount: number;
	readonly items: readonly T[];
} {
	const pageCount = Math.max(1, Math.ceil(members.length / pageSize));
	const safePage = Math.min(Math.max(1, page), pageCount);
	const start = (safePage - 1) * pageSize;
	return {
		page: safePage,
		pageCount,
		items: members.slice(start, start + pageSize),
	};
}
