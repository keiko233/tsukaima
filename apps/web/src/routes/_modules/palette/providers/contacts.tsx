"use client";

import { keepPreviousData, useQuery } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { AlertCircle, User, Users } from "lucide-react";
import { useMemo } from "react";
import { orpc } from "@/lib/api";
import { m } from "@/paraglide/messages";
import type { PaletteItem } from "@tsukaima/ui";
import type { PaletteGroupResult } from "./types";

const MAX_CONTACTS = 5;

export interface ContactPaletteUser {
	readonly id: string;
	readonly displayName: string;
	readonly preferredName?: string | null;
}

export interface ContactPaletteGroup {
	readonly id: string;
	readonly title: string;
	readonly memberCount: number;
}

export function buildContactsPaletteItems({
	searchText,
	users,
	groups,
	usersError,
	groupsError,
	onOpenUser,
	onOpenGroup,
	onRetryUsers,
	onRetryGroups,
}: {
	readonly searchText: string;
	readonly users: readonly ContactPaletteUser[];
	readonly groups: readonly ContactPaletteGroup[];
	readonly usersError: boolean;
	readonly groupsError: boolean;
	readonly onOpenUser: (userId: string) => void;
	readonly onOpenGroup: (groupId: string) => void;
	readonly onRetryUsers: () => void;
	readonly onRetryGroups: () => void;
}): PaletteItem[] {
	const needle = searchText.trim().toLowerCase();
	if (needle.length === 0) return [];

	const results: PaletteItem[] = [];

	if (!usersError) {
		for (const user of users) {
			if (results.length >= MAX_CONTACTS) break;
			const name = user.preferredName || user.displayName;
			const matches =
				name.toLowerCase().includes(needle) ||
				user.displayName.toLowerCase().includes(needle);
			if (!matches) continue;
			results.push({
				id: `contact:user:${user.id}`,
				group: "contacts",
				icon: <User aria-hidden="true" />,
				title: name,
				detail: m.shell_palette_contact_person(),
				matched: true,
				run: () => onOpenUser(user.id),
			});
		}
	}

	if (!groupsError) {
		for (const group of groups) {
			if (results.length >= MAX_CONTACTS) break;
			if (!group.title.toLowerCase().includes(needle)) continue;
			results.push({
				id: `contact:group:${group.id}`,
				group: "contacts",
				icon: <Users aria-hidden="true" />,
				title: group.title,
				detail: m.shell_palette_contact_group({ count: group.memberCount }),
				matched: true,
				run: () => onOpenGroup(group.id),
			});
		}
	}

	if (usersError || groupsError) {
		results.push({
			id: "contacts:error",
			group: "contacts",
			icon: <AlertCircle aria-hidden="true" />,
			title: m.shell_palette_group_failed(),
			detail: m.shell_palette_retry(),
			matched: true,
			keepOpen: true,
			run: () => {
				if (usersError) onRetryUsers();
				if (groupsError) onRetryGroups();
			},
		});
	}

	return results;
}

export function useContactsPaletteProvider(
	searchText: string,
	enabled: boolean,
): PaletteGroupResult {
	const navigate = useNavigate();
	const needle = searchText.trim().toLowerCase();
	const active = enabled && needle.length > 0;
	const usersQuery = useQuery({
		...orpc.admin.users.list.queryOptions(),
		enabled: active,
		placeholderData: keepPreviousData,
	});
	const groupsQuery = useQuery({
		...orpc.admin.groups.list.queryOptions(),
		enabled: active,
		placeholderData: keepPreviousData,
	});

	const items = useMemo<PaletteItem[]>(
		() =>
			buildContactsPaletteItems({
				searchText,
				users: usersQuery.data ?? [],
				groups: groupsQuery.data ?? [],
				usersError: usersQuery.isError,
				groupsError: groupsQuery.isError,
				onOpenUser: (userId) =>
					void navigate({ params: { userId }, to: "/contacts/people/$userId" }),
				onOpenGroup: (groupId) =>
					void navigate({ params: { groupId }, to: "/contacts/groups/$groupId" }),
				onRetryUsers: () => void usersQuery.refetch(),
				onRetryGroups: () => void groupsQuery.refetch(),
			}),
		[searchText, groupsQuery, navigate, usersQuery],
	);

	return { items, loading: usersQuery.isFetching || groupsQuery.isFetching };
}
