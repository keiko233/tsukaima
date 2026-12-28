"use client";

import { useQuery } from "@tanstack/react-query";
import { Link, useNavigate, useRouterState } from "@tanstack/react-router";
import { Search, Users } from "lucide-react";
import { useState } from "react";
import {
	Avatar,
	Button,
	Disclosure,
	DisclosurePanel,
	DisclosureTrigger,
	EmptyState,
	ErrorState,
	IconButton,
	Input,
	ListRow,
	SectionLabel,
	SegmentedControl,
	SidebarHeader,
	Skeleton,
	StatusIcon,
	Tag,
} from "@tsukaima/ui";
import { orpc } from "@/lib/api";
import { statusFromContactRequest } from "@/lib/status";
import { m } from "@/paraglide/messages";
import { formatDateTime, formatTimestamp } from "../lib/format";
import { useShellActions } from "../shell/shell-navigation";
import {
	groupMetaLine,
	matchesGroupSearch,
	matchesRequestSearch,
	matchesUserSearch,
	parseContactsFilter,
	requestKindLine,
	requestOutcomeLabel,
	resolveRequestDisplayName,
	resolveUserDisplayName,
	resolveUserIdentityLine,
	userKindTagLabel,
	type ContactsFilter,
} from "./contacts-helpers";

function selectedIdAfter(pathname: string, prefix: string): string | undefined {
	if (!pathname.startsWith(prefix)) return undefined;
	const encoded = pathname.slice(prefix.length).split("/")[0];
	if (encoded === undefined || encoded.length === 0) return undefined;
	try {
		return decodeURIComponent(encoded);
	} catch {
		return encoded;
	}
}

export function ContactsSidebar({ onNavigate }: { readonly onNavigate: () => void }) {
	const { openPalette } = useShellActions();
	const navigate = useNavigate();
	const [search, setSearch] = useState("");
	const pathname = useRouterState({ select: (state) => state.location.pathname });
	const filterParam = useRouterState({
		select: (state) => (state.location.search as { filter?: string }).filter,
	});

	const activeFilter: ContactsFilter = parseContactsFilter(filterParam);
	const selectedUserId =
		selectedIdAfter(pathname, "/contacts/people/") ?? selectedIdAfter(pathname, "/users/");
	const selectedGroupId =
		selectedIdAfter(pathname, "/contacts/groups/") ?? selectedIdAfter(pathname, "/groups/");
	const selectedRequestId =
		selectedIdAfter(pathname, "/contacts/requests/") ?? selectedIdAfter(pathname, "/requests/");

	const pendingQuery = useQuery(
		orpc.admin.requests.list.queryOptions({ input: { status: "pending" } }),
	);
	const processedQuery = useQuery(
		orpc.admin.requests.list.queryOptions({ input: { status: "processed" } }),
	);
	const groupsQuery = useQuery(orpc.admin.groups.list.queryOptions());
	const usersQuery = useQuery(orpc.admin.users.list.queryOptions());

	const groups = groupsQuery.data ?? [];
	const users = usersQuery.data ?? [];
	const pendingRequests = pendingQuery.data ?? [];
	const processedRequests = processedQuery.data ?? [];

	const filteredPending = pendingRequests.filter((request) =>
		matchesRequestSearch(request, groups, search),
	);
	const filteredGroups = groups.filter((group) => matchesGroupSearch(group, search));
	const filteredUsers = users.filter((user) => matchesUserSearch(user, search));
	const filteredProcessed = processedRequests.filter((request) =>
		matchesRequestSearch(request, groups, search),
	);

	const showAll = activeFilter === "all";
	const showGroups = showAll || activeFilter === "groups";
	const showPeople = showAll || activeFilter === "people";
	const hasQuery = search.trim().length > 0;

	const visibleQueriesLoaded = showAll
		? !pendingQuery.isPending &&
			!processedQuery.isPending &&
			!groupsQuery.isPending &&
			!usersQuery.isPending
		: activeFilter === "people"
			? !usersQuery.isPending
			: !groupsQuery.isPending;

	const visibleHasError = showAll
		? pendingQuery.isError || processedQuery.isError || groupsQuery.isError || usersQuery.isError
		: activeFilter === "people"
			? usersQuery.isError
			: groupsQuery.isError;

	const rawVisibleCount = showAll
		? pendingRequests.length + processedRequests.length + groups.length + users.length
		: activeFilter === "people"
			? users.length
			: groups.length;

	const filteredVisibleCount = showAll
		? filteredPending.length +
			filteredProcessed.length +
			filteredGroups.length +
			filteredUsers.length
		: activeFilter === "people"
			? filteredUsers.length
			: filteredGroups.length;

	const isFirstRunEmpty =
		visibleQueriesLoaded && !visibleHasError && !hasQuery && rawVisibleCount === 0;
	const isFilteredEmpty =
		visibleQueriesLoaded && hasQuery && filteredVisibleCount === 0 && !visibleHasError;

	const changeFilter = (next: ContactsFilter) => {
		void navigate({
			to: "/contacts",
			search: next === "all" ? {} : { filter: next },
		});
	};

	return (
		<div className="flex min-h-0 flex-1 flex-col">
			<SidebarHeader
				title={m.shell_nav_contacts()}
				actions={
					<IconButton
						label={m.shell_search()}
						onClick={openPalette}
						size="sm"
						icon={<Search aria-hidden="true" />}
						className="md:hidden"
					/>
				}
			>
				<Input
					type="search"
					aria-label={m.contacts_search_placeholder()}
					placeholder={m.contacts_search_placeholder()}
					value={search}
					onValueChange={setSearch}
					leadingIcon={<Search aria-hidden="true" />}
				/>
				<SegmentedControl<ContactsFilter>
					size="sm"
					fullWidth
					aria-label={m.shell_nav_contacts()}
					value={activeFilter}
					onValueChange={changeFilter}
					options={[
						{ value: "all", label: m.contacts_filter_all() },
						{ value: "people", label: m.contacts_filter_people() },
						{ value: "groups", label: m.contacts_filter_groups() },
					]}
				/>
			</SidebarHeader>

			<div className="flex min-h-0 flex-1 flex-col gap-0.5 overflow-y-auto px-2 pb-3 max-md:px-0">
				{isFirstRunEmpty ? (
					<div className="grid flex-1 place-items-center p-2">
						<EmptyState
							icon={<Users aria-hidden="true" />}
							description={m.contacts_empty_first_run()}
							title={m.shell_nav_contacts()}
							action={
								<Button
									size="sm"
									variant="secondary"
									render={<Link to="/plugins" search={{ surface: "channel" }} />}
									onClick={onNavigate}
								>
									{m.contacts_view_channels()}
								</Button>
							}
						/>
					</div>
				) : isFilteredEmpty ? (
					<div className="grid flex-1 place-items-center p-2">
						<EmptyState
							icon={<Search aria-hidden="true" />}
							title={m.contacts_empty_filtered()}
							action={
								<Button size="sm" variant="secondary" onClick={() => setSearch("")}>
									{m.contacts_clear_search()}
								</Button>
							}
						/>
					</div>
				) : (
					<>
						{showAll ? (
							<section aria-label={m.contacts_section_new_requests()}>
								{pendingQuery.isPending ? (
									<div className="px-2 py-2">
										<Skeleton variant="rows" count={2} />
									</div>
								) : pendingQuery.isError ? (
									<>
										<SectionLabel>{m.contacts_section_new_requests()}</SectionLabel>
										<ErrorState
											variant="row"
											title={m.contacts_section_load_failed()}
											onRetry={() => void pendingQuery.refetch()}
										/>
									</>
								) : filteredPending.length > 0 ? (
									<>
										<SectionLabel count={filteredPending.length}>
											{m.contacts_section_new_requests()}
										</SectionLabel>
										<ul className="flex flex-col gap-0.5">
											{filteredPending.map((request) => {
												const name = resolveRequestDisplayName(request);
												return (
													<ListRow
														key={request.id}
														selected={request.id === selectedRequestId}
														leading={<Avatar decorative name={name} size={32} />}
														title={name}
														description={requestKindLine(request, groups)}
														status={<StatusIcon state="wait" size={16} />}
														render={
															<Link
																to="/contacts/requests/$requestId"
																params={{ requestId: request.id }}
																onClick={onNavigate}
															/>
														}
													/>
												);
											})}
										</ul>
									</>
								) : null}
							</section>
						) : null}

						{showGroups ? (
							<section aria-label={m.contacts_section_groups()}>
								{groupsQuery.isPending ? (
									<div className="px-2 py-2">
										<Skeleton variant="rows" count={2} />
									</div>
								) : groupsQuery.isError ? (
									<>
										<SectionLabel>{m.contacts_section_groups()}</SectionLabel>
										<ErrorState
											variant="row"
											title={m.contacts_section_load_failed()}
											onRetry={() => void groupsQuery.refetch()}
										/>
									</>
								) : filteredGroups.length > 0 ? (
									<>
										<SectionLabel count={filteredGroups.length}>
											{m.contacts_section_groups()}
										</SectionLabel>
										<ul className="flex flex-col gap-0.5">
											{filteredGroups.map((group) => (
												<ListRow
													key={group.id}
													selected={group.id === selectedGroupId}
													leading={<Avatar decorative name={group.title} size={32} />}
													title={group.title}
													description={groupMetaLine(group.memberCount, group.sessionCount)}
													render={
														<Link
															to="/contacts/groups/$groupId"
															params={{ groupId: group.id }}
															onClick={onNavigate}
														/>
													}
												/>
											))}
										</ul>
									</>
								) : null}
							</section>
						) : null}

						{showPeople ? (
							<section aria-label={m.contacts_section_people()}>
								{usersQuery.isPending ? (
									<div className="px-2 py-2">
										<Skeleton variant="rows" count={3} />
									</div>
								) : usersQuery.isError ? (
									<>
										<SectionLabel>{m.contacts_section_people()}</SectionLabel>
										<ErrorState
											variant="row"
											title={m.contacts_section_load_failed()}
											onRetry={() => void usersQuery.refetch()}
										/>
									</>
								) : filteredUsers.length > 0 ? (
									<>
										<SectionLabel count={filteredUsers.length}>
											{m.contacts_section_people()}
										</SectionLabel>
										<ul className="flex flex-col gap-0.5">
											{filteredUsers.map((user) => {
												const name = resolveUserDisplayName(user);
												const kindTag = userKindTagLabel(user.kind);
												return (
													<ListRow
														key={user.id}
														selected={user.id === selectedUserId}
														leading={<Avatar decorative name={name} size={32} />}
														title={
															kindTag === null ? (
																name
															) : (
																<span className="inline-flex min-w-0 items-center gap-1.5">
																	<span className="truncate">{name}</span>
																	<Tag className="shrink-0">{kindTag}</Tag>
																</span>
															)
														}
														description={resolveUserIdentityLine(user)}
														render={
															<Link
																to="/contacts/people/$userId"
																params={{ userId: user.id }}
																onClick={onNavigate}
															/>
														}
													/>
												);
											})}
										</ul>
									</>
								) : null}
							</section>
						) : null}

						{showAll ? (
							<section aria-label={m.contacts_section_handled()}>
								{processedQuery.isError ? (
									<>
										<SectionLabel>{m.contacts_section_handled()}</SectionLabel>
										<ErrorState
											variant="row"
											title={m.contacts_section_load_failed()}
											onRetry={() => void processedQuery.refetch()}
										/>
									</>
								) : !processedQuery.isPending && filteredProcessed.length > 0 ? (
									<Disclosure defaultOpen={false} className="mt-2">
										<DisclosureTrigger className="px-3 text-xs font-medium text-muted-foreground hover:text-ink">
											<span className="flex items-center justify-between gap-2">
												<span>{m.contacts_section_handled()}</span>
												<span className="tabular-nums">{filteredProcessed.length}</span>
											</span>
										</DisclosureTrigger>
										<DisclosurePanel className="py-1 ps-0">
											<ul className="flex flex-col gap-0.5">
												{filteredProcessed.map((request) => {
													const name = resolveRequestDisplayName(request);
													const handledIso = request.resolvedAt ?? request.updatedAt;
													const statusPresentation = statusFromContactRequest(request.status);
													return (
														<ListRow
															key={request.id}
															selected={request.id === selectedRequestId}
															leading={<Avatar decorative name={name} size={32} />}
															title={name}
															description={requestOutcomeLabel(request.status)}
															meta={
																<time dateTime={handledIso} title={formatDateTime(handledIso)}>
																	{formatTimestamp(handledIso)}
																</time>
															}
															status={
																request.status === "failed" || request.status === "uncertain" ? (
																	<StatusIcon state={statusPresentation.state} size={14} />
																) : undefined
															}
															render={
																<Link
																	to="/contacts/requests/$requestId"
																	params={{ requestId: request.id }}
																	onClick={onNavigate}
																/>
															}
														/>
													);
												})}
											</ul>
										</DisclosurePanel>
									</Disclosure>
								) : null}
							</section>
						) : null}
					</>
				)}
			</div>
		</div>
	);
}
