"use client";

import { useQuery } from "@tanstack/react-query";
import { Link, useNavigate } from "@tanstack/react-router";
import { ChevronRight, MessageCircle, ShieldAlert, UsersRound } from "lucide-react";
import { useEffect, useState } from "react";
import {
	Button,
	EmptyState,
	ErrorState,
	ListRow,
	PageHeader,
	PreferenceRow,
	SettingsGroup,
	Skeleton,
	Table,
	type TableColumn,
} from "@tsukaima/ui";
import type { GroupDetail } from "@tsukaima/contracts";
import { orpc } from "@/lib/api";
import { m } from "@/paraglide/messages";
import { useShellNavigation } from "../shell/shell-navigation";
import {
	CONTACTS_MEMBER_PAGE_SIZE,
	groupMemberRoleLabel,
	groupSessionStatusLabel,
	memberCountLabel,
	paginateMembers,
} from "./contacts-helpers";

type GroupMemberRow = GroupDetail["members"][number];

export function GroupDetailPage({ groupId }: { readonly groupId: string }) {
	const navigate = useNavigate();
	const { mobile } = useShellNavigation();
	const [memberPage, setMemberPage] = useState(1);

	useEffect(() => {
		setMemberPage(1);
	}, [groupId]);

	const detail = useQuery(orpc.admin.groups.get.queryOptions({ input: { groupId } }));

	const back = mobile
		? {
				label: m.shell_nav_contacts(),
				onBack: () => void navigate({ to: "/contacts" }),
			}
		: undefined;

	if (detail.isPending) {
		return (
			<div className="flex h-full min-h-0 flex-col bg-background">
				<PageHeader title={m.shell_nav_contacts()} {...(back ? { back } : {})} />
				<div className="max-w-reading p-6 max-md:p-4">
					<Skeleton variant="form" count={4} />
				</div>
			</div>
		);
	}

	if (detail.isError) {
		return (
			<div className="flex h-full min-h-0 flex-col bg-background">
				<PageHeader title={m.shell_nav_contacts()} {...(back ? { back } : {})} />
				<div className="grid flex-1 place-items-center p-6">
					<ErrorState
						variant="block"
						title={detail.error.message}
						onRetry={() => void detail.refetch()}
					/>
				</div>
			</div>
		);
	}

	const group = detail.data;
	if (group === null || group === undefined) {
		return (
			<div className="flex h-full min-h-0 flex-col bg-background">
				<PageHeader title={m.group_not_found()} {...(back ? { back } : {})} />
				<div className="grid flex-1 place-items-center p-6">
					<EmptyState
						icon={<UsersRound aria-hidden="true" />}
						title={m.group_not_found()}
						description={m.groups_select_description()}
					/>
				</div>
			</div>
		);
	}

	const paged = paginateMembers(group.members, memberPage, CONTACTS_MEMBER_PAGE_SIZE);

	const memberColumns: readonly TableColumn<GroupMemberRow>[] = [
		{
			id: "name",
			header: m.contacts_member_col_name(),
			cell: (member) => (
				<Link
					to="/contacts/people/$userId"
					params={{ userId: member.userId }}
					className="text-accent-ink hover:underline"
				>
					{member.displayName}
				</Link>
			),
		},
		{
			id: "role",
			header: m.contacts_member_col_role(),
			cell: (member) => (
				<span className="whitespace-nowrap">{groupMemberRoleLabel(member.role)}</span>
			),
		},
		{
			id: "platformRole",
			header: m.contacts_member_col_platform_role(),
			cell: (member) => (
				<span className="whitespace-nowrap">
					{member.platformRole
						? groupMemberRoleLabel(member.platformRole)
						: m.contacts_empty_value()}
				</span>
			),
		},
	];

	return (
		<div className="flex h-full min-h-0 flex-col bg-background">
			<PageHeader
				title={group.title}
				meta={[memberCountLabel(group.memberCount)]}
				{...(back ? { back } : {})}
			/>

			<div className="min-h-0 flex-1 overflow-y-auto">
				<div className="flex min-w-0 max-w-reading flex-col gap-6 p-6 max-md:p-4">
					<section className="flex min-w-0 flex-col gap-2">
						<h2 className="text-base font-semibold text-ink">{m.group_members()}</h2>
						{group.members.length === 0 ? (
							<SettingsGroup>
								<PreferenceRow label={m.group_no_members()} />
							</SettingsGroup>
						) : (
							<>
								<Table
									label={m.group_members()}
									columns={memberColumns}
									rows={paged.items}
									rowKey={(member) => member.userId}
								/>
								{paged.pageCount > 1 ? (
									<div className="flex items-center justify-between gap-2 pt-1">
										<span className="text-xs text-muted-foreground tabular-nums">
											{m.contacts_pagination_page({
												page: paged.page,
												total: paged.pageCount,
											})}
										</span>
										<div className="flex items-center gap-2">
											<Button
												size="sm"
												variant="secondary"
												disabled={paged.page <= 1}
												onClick={() => setMemberPage((prev) => Math.max(1, prev - 1))}
											>
												{m.contacts_pagination_prev()}
											</Button>
											<Button
												size="sm"
												variant="secondary"
												disabled={paged.page >= paged.pageCount}
												onClick={() =>
													setMemberPage((prev) => Math.min(paged.pageCount, prev + 1))
												}
											>
												{m.contacts_pagination_next()}
											</Button>
										</div>
									</div>
								) : null}
							</>
						)}
					</section>

					<SettingsGroup title={m.group_sessions()}>
						{group.sessions.length === 0 ? (
							<PreferenceRow label={m.group_no_sessions()} />
						) : (
							<ul>
								{group.sessions.map((session) => (
									<ListRow
										key={session.id}
										variant="page"
										className="last:border-b-0"
										leading={<MessageCircle className="size-4 text-muted-foreground" aria-hidden="true" />}
										title={session.title ?? session.id}
										description={groupSessionStatusLabel(session.status)}
										status={<ChevronRight className="size-4 text-muted-foreground" aria-hidden="true" />}
										render={
											<Link
												to="/chat/$sessionId"
												params={{ sessionId: session.id }}
											/>
										}
									/>
								))}
							</ul>
						)}
					</SettingsGroup>

					<p className="flex items-start gap-2 text-xs text-muted-foreground">
						<ShieldAlert className="mt-0.5 size-3.5 shrink-0" aria-hidden="true" />
						<span>{m.group_management_unavailable()}</span>
					</p>
				</div>
			</div>
		</div>
	);
}
