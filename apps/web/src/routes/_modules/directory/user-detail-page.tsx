"use client";

import { useQuery } from "@tanstack/react-query";
import { Link, useNavigate } from "@tanstack/react-router";
import { ChevronRight, Copy, MessageCircle, UserRoundX, Users } from "lucide-react";
import {
	EmptyState,
	ErrorState,
	IconButton,
	ListRow,
	PageHeader,
	PreferenceRow,
	SettingsGroup,
	Skeleton,
	Tag,
	TextLink,
} from "@tsukaima/ui";
import { orpc } from "@/lib/api";
import { useToast } from "@/lib/toast";
import { m } from "@/paraglide/messages";
import { useShellNavigation } from "../shell/shell-navigation";
import { resolveUserDisplayName, userKindTagLabel } from "./contacts-helpers";
import { ContactsTrustSelect } from "./contacts-trust-select";

export function UserDetailPage({ userId }: { readonly userId: string }) {
	const navigate = useNavigate();
	const toast = useToast();
	const { mobile } = useShellNavigation();
	const detail = useQuery(orpc.admin.users.get.queryOptions({ input: { userId } }));
	const memoriesQuery = useQuery({
		...orpc.admin.memory.list.queryOptions({ input: { limit: 4, subjectUserId: userId } }),
		enabled: detail.data !== null && detail.data !== undefined,
	});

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

	const user = detail.data;
	if (user === null || user === undefined) {
		return (
			<div className="flex h-full min-h-0 flex-col bg-background">
				<PageHeader title={m.user_not_found()} {...(back ? { back } : {})} />
				<div className="grid flex-1 place-items-center p-6">
					<EmptyState
						icon={<UserRoundX aria-hidden="true" />}
						title={m.user_not_found()}
						description={m.users_select_description()}
					/>
				</div>
			</div>
		);
	}

	const displayName = resolveUserDisplayName(user);
	const kindTag = userKindTagLabel(user.kind);
	const memories = memoriesQuery.data ?? [];
	const visibleMemories = memories.slice(0, 3);

	const copyId = async (value: string) => {
		try {
			await navigator.clipboard.writeText(value);
			toast.success(m.contacts_id_copied());
		} catch {
			// Ignore clipboard failures in restricted browser contexts.
		}
	};

	return (
		<div className="flex h-full min-h-0 flex-col bg-background">
			<PageHeader
				title={displayName}
				meta={kindTag ? [<Tag key="kind">{kindTag}</Tag>] : undefined}
				{...(back ? { back } : {})}
			/>

			<div className="min-h-0 flex-1 overflow-y-auto">
				<div className="flex max-w-reading flex-col gap-6 p-6 max-md:p-4">
					<SettingsGroup title={m.user_identities()}>
						{user.identities.length === 0 ? (
							<PreferenceRow label={m.contacts_identity_empty()} />
						) : (
							user.identities.map((identity) => (
								<PreferenceRow
									key={identity.id}
									inline
									label={identity.platform}
									hint={
										<span className="flex flex-wrap items-center gap-x-2 gap-y-0.5">
											<span className="font-mono break-all text-ink-soft">
												{identity.externalId}
											</span>
											<span aria-hidden="true">·</span>
											<span>
												{m.contacts_identity_account()}{" "}
												<span className="font-mono">{identity.platformAccountId}</span>
											</span>
										</span>
									}
								>
									<IconButton
										size="sm"
										label={m.contacts_copy_id()}
										icon={<Copy aria-hidden="true" />}
										onClick={() => void copyId(identity.externalId)}
									/>
								</PreferenceRow>
							))
						)}
					</SettingsGroup>

					<SettingsGroup title={m.contacts_profile()}>
						{user.preferredName && user.preferredName !== user.displayName ? (
							<PreferenceRow label={m.contacts_display_name()}>
								<span className="text-sm text-ink-soft">{user.displayName}</span>
							</PreferenceRow>
						) : null}

						<PreferenceRow label={m.user_trust()} hint={m.contacts_trust_hint()}>
							<ContactsTrustSelect
								ariaLabel={m.user_trust()}
								currentTrustLevel={user.trustLevel}
								userId={user.id}
							/>
						</PreferenceRow>

						<PreferenceRow label={m.user_aliases()}>
							{user.aliases.length === 0 ? (
								<span className="text-sm text-muted-foreground">{m.contacts_empty_value()}</span>
							) : (
								<div className="flex flex-wrap justify-end gap-1.5">
									{user.aliases.map((alias) => (
										<Tag key={alias}>{alias}</Tag>
									))}
								</div>
							)}
						</PreferenceRow>

						<PreferenceRow label={m.user_notes()} align="start">
							{user.notes ? (
								<p className="max-w-sm text-sm wrap-anywhere whitespace-pre-wrap text-ink-soft">
									{user.notes}
								</p>
							) : (
								<span className="text-sm text-muted-foreground">{m.contacts_empty_value()}</span>
							)}
						</PreferenceRow>
					</SettingsGroup>

					<SettingsGroup title={m.user_chats()}>
						{user.chats.length === 0 ? (
							<PreferenceRow label={m.user_no_chat()} />
						) : (
							<ul>
								{user.chats.map((chat) => {
									if (chat.sessions.length === 0) {
										return (
											<ListRow
												key={chat.id}
												variant="page"
												className="last:border-b-0"
												leading={<MessageCircle className="size-4 text-muted-foreground" aria-hidden="true" />}
												title={chat.title}
												description={m.chat_object_not_found()}
											/>
										);
									}
									return chat.sessions.map((session) => (
										<ListRow
											key={session.id}
											variant="page"
											className="last:border-b-0"
											leading={<MessageCircle className="size-4 text-muted-foreground" aria-hidden="true" />}
											title={chat.title}
											description={session.title ?? session.id}
											status={<ChevronRight className="size-4 text-muted-foreground" aria-hidden="true" />}
											render={
												<Link
													to="/chat/$sessionId"
													params={{ sessionId: session.id }}
												/>
											}
										/>
									));
								})}
							</ul>
						)}
					</SettingsGroup>

					<SettingsGroup title={m.user_groups()}>
						{user.groups.length === 0 ? (
							<PreferenceRow label={m.user_no_groups()} />
						) : (
							<ul>
								{user.groups.map((group) => (
									<ListRow
										key={group.id}
										variant="page"
										className="last:border-b-0"
										leading={<Users className="size-4 text-muted-foreground" aria-hidden="true" />}
										title={group.title}
										status={<ChevronRight className="size-4 text-muted-foreground" aria-hidden="true" />}
										render={
											<Link
												to="/contacts/groups/$groupId"
												params={{ groupId: group.id }}
											/>
										}
									/>
								))}
							</ul>
						)}
					</SettingsGroup>

					<SettingsGroup
						title={m.contacts_known_memories()}
						actions={
							memories.length > 0 ? (
								<TextLink render={<Link to="/library/memories" search={{ scope: "user" }} />}>
									{m.contacts_view_all()}
								</TextLink>
							) : undefined
						}
					>
						{memoriesQuery.isPending ? (
							<div className="p-4">
								<Skeleton variant="text" count={2} />
							</div>
						) : memoriesQuery.isError ? (
							<ErrorState
								variant="row"
								title={m.contacts_section_load_failed()}
								onRetry={() => void memoriesQuery.refetch()}
							/>
						) : visibleMemories.length === 0 ? (
							<PreferenceRow label={m.contacts_memory_empty({ name: displayName })} />
						) : (
							visibleMemories.map((memory) => (
								<PreferenceRow
									key={memory.id}
									label={memory.summary}
									hint={memory.content !== memory.summary ? memory.content : undefined}
								/>
							))
						)}
					</SettingsGroup>
				</div>
			</div>
		</div>
	);
}
