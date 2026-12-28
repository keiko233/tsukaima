"use client";

import { Link } from "@tanstack/react-router";
import type { GroupSummary, MemoryRow, RequestRow, UserDetail, UserSummary } from "@tsukaima/contracts";
import {
	ErrorState,
	PreferenceRow,
	RunLedger,
	SettingsGroup,
	TextLink,
	type LedgerStep,
} from "@tsukaima/ui";
import { m } from "@/paraglide/messages";
import { buildRequestHistoryEntries, memoryCountLabel } from "./contacts-helpers";
import { ContactsTrustSelect } from "./contacts-trust-select";

export function RequestKnownSections({
	displayName,
	groups,
	historyError,
	matchedUser,
	matchedUserDetail,
	matchedUserError,
	memories,
	memoriesError,
	onRetryHistory,
	onRetryMemories,
	onRetryUser,
	requesterHistory,
	selectedRequest,
}: {
	readonly displayName: string;
	readonly groups: readonly GroupSummary[];
	readonly historyError: boolean;
	readonly matchedUser: UserSummary | undefined;
	readonly matchedUserDetail: UserDetail | null | undefined;
	readonly matchedUserError: boolean;
	readonly memories: readonly MemoryRow[];
	readonly memoriesError: boolean;
	readonly onRetryHistory: () => void;
	readonly onRetryMemories: () => void;
	readonly onRetryUser: () => void;
	readonly requesterHistory: readonly RequestRow[];
	readonly selectedRequest: RequestRow;
}) {
	const sharedGroups = matchedUserDetail?.groups ?? [];
	const firstMemory = memories[0];

	const historyEntries = buildRequestHistoryEntries(
		requesterHistory.length > 0 ? requesterHistory : [selectedRequest],
		groups,
	);
	const historySteps: LedgerStep[] = historyEntries.map((entry) => ({
		id: entry.id,
		state: entry.state,
		title: entry.title,
		meta: (
			<time dateTime={entry.timestamp} title={entry.metaFull}>
				{entry.metaLabel}
			</time>
		),
		...(entry.detail ? { detail: entry.detail } : {}),
	}));

	return (
		<>
			<SettingsGroup title={m.contacts_what_we_know()}>
				{matchedUserError ? (
					<ErrorState
						variant="row"
						title={m.contacts_section_load_failed()}
						onRetry={onRetryUser}
					/>
				) : (
					<PreferenceRow
						label={m.contacts_known_groups()}
						hint={
							matchedUser === undefined ? (
								m.contacts_known_no_profile()
							) : sharedGroups.length === 0 ? (
								m.user_no_groups()
							) : (
								<span className="flex flex-wrap gap-x-3 gap-y-1">
									{sharedGroups.map((group) => (
										<Link
											key={group.id}
											to="/contacts/groups/$groupId"
											params={{ groupId: group.id }}
											className="text-accent-ink hover:underline"
										>
											{group.title}
										</Link>
									))}
								</span>
							)
						}
					/>
				)}

				{memoriesError ? (
					<ErrorState
						variant="row"
						title={m.contacts_section_load_failed()}
						onRetry={onRetryMemories}
					/>
				) : (
					<PreferenceRow
						label={m.contacts_known_memories()}
						hint={
							matchedUser === undefined || memories.length === 0
								? m.contacts_memory_empty({ name: displayName })
								: `${memoryCountLabel(memories.length)}${firstMemory ? ` · ${firstMemory.summary}` : ""}`
						}
					>
						{matchedUser !== undefined && memories.length > 0 ? (
							<TextLink render={<Link to="/library/memories" search={{ scope: "user" }} />}>
								{m.contacts_view_all()}
							</TextLink>
						) : null}
					</PreferenceRow>
				)}

				<PreferenceRow label={m.user_trust()} hint={m.contacts_trust_hint()}>
					{matchedUser !== undefined ? (
						<ContactsTrustSelect
							ariaLabel={m.user_trust()}
							currentTrustLevel={matchedUserDetail?.trustLevel ?? matchedUser.trustLevel}
							userId={matchedUser.id}
						/>
					) : (
						<span className="text-sm text-muted-foreground">{m.contacts_empty_value()}</span>
					)}
				</PreferenceRow>
			</SettingsGroup>

			<section className="flex flex-col gap-2">
				<h3 className="text-base font-semibold text-ink">{m.contacts_history()}</h3>
				{historyError ? (
					<div className="rounded-xl border border-border bg-card">
						<ErrorState
							variant="row"
							title={m.contacts_section_load_failed()}
							onRetry={onRetryHistory}
						/>
					</div>
				) : (
					<RunLedger label={m.contacts_history()} steps={historySteps} />
				)}
			</section>
		</>
	);
}
