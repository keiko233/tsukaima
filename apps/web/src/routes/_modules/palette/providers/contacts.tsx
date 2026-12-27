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

export function useContactsPaletteProvider(
	debouncedQuery: string,
	enabled: boolean,
): PaletteGroupResult {
	const navigate = useNavigate();
	const needle = debouncedQuery.trim().toLowerCase();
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

	const items = useMemo<PaletteItem[]>(() => {
		if (needle.length === 0) return [];
		if (usersQuery.isError && groupsQuery.isError) {
			return [
				{
					id: "contacts:error",
					group: "contacts",
					icon: <AlertCircle aria-hidden="true" />,
					title: m.shell_palette_group_failed(),
					detail: m.shell_palette_retry(),
					matched: true,
					keepOpen: true,
					run: () => {
						void usersQuery.refetch();
						void groupsQuery.refetch();
					},
				},
			];
		}

		const results: PaletteItem[] = [];

		for (const user of usersQuery.data ?? []) {
			const name = user.preferredName || user.displayName;
			const matches =
				needle.length === 0 ||
				name.toLowerCase().includes(needle) ||
				user.displayName.toLowerCase().includes(needle);
			if (!matches) continue;
			results.push({
				id: `contact:user:${user.id}`,
				group: "contacts",
				icon: <User aria-hidden="true" />,
				title: name,
				detail: m.shell_palette_contact_person(),
				run: () =>
					void navigate({ params: { userId: user.id }, to: "/contacts/people/$userId" }),
			});
			if (results.length >= MAX_CONTACTS) return results;
		}

		for (const group of groupsQuery.data ?? []) {
			const matches = needle.length === 0 || group.title.toLowerCase().includes(needle);
			if (!matches) continue;
			results.push({
				id: `contact:group:${group.id}`,
				group: "contacts",
				icon: <Users aria-hidden="true" />,
				title: group.title,
				detail: m.shell_palette_contact_group({ count: group.memberCount }),
				run: () =>
					void navigate({ params: { groupId: group.id }, to: "/contacts/groups/$groupId" }),
			});
			if (results.length >= MAX_CONTACTS) return results;
		}

		return results;
	}, [debouncedQuery, groupsQuery, navigate, usersQuery]);

	return { items, loading: usersQuery.isFetching || groupsQuery.isFetching };
}
