"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { Inbox } from "lucide-react";
import { useEffect, useState } from "react";
import {
	Avatar,
	Banner,
	Button,
	ConfirmDialog,
	EmptyState,
	ErrorState,
	KeyValue,
	PageHeader,
	Skeleton,
	StatusBadge,
	TextLink,
} from "@tsukaima/ui";
import { orpc } from "@/lib/api";
import { statusFromContactRequest } from "@/lib/status";
import { errorMessage, useToast } from "@/lib/toast";
import { useConnection } from "@/lib/use-event-stream";
import { m } from "@/paraglide/messages";
import { getLocale } from "@/paraglide/runtime";
import { formatDateTime, formatTimestamp } from "../lib/format";
import { useShellNavigation } from "../shell/shell-navigation";
import {
	findMatchingUser,
	isRequestChannelConnected,
	requestKindLine,
	requestOutcomeLabel,
	resolveChannelDisplayName,
	resolveRequestDisplayName,
} from "./contacts-helpers";
import { RequestDeclineDialog } from "./request-decline-dialog";
import { RequestKnownSections } from "./request-known-sections";

export function RequestDetailPage({ requestId }: { readonly requestId: string }) {
	const navigate = useNavigate();
	const toast = useToast();
	const queryClient = useQueryClient();
	const { mobile } = useShellNavigation();
	const { disconnected } = useConnection();
	const [confirmAction, setConfirmAction] = useState<"approve" | "reject" | null>(null);
	const [declineReasonOpen, setDeclineReasonOpen] = useState(false);

	useEffect(() => {
		setConfirmAction(null);
		setDeclineReasonOpen(false);
	}, [requestId]);

	const requestQuery = useQuery(orpc.admin.requests.get.queryOptions({ input: { requestId } }));
	const diagnosticsQuery = useQuery(orpc.admin.diagnostics.status.queryOptions());
	const groupsQuery = useQuery(orpc.admin.groups.list.queryOptions());
	const usersQuery = useQuery(orpc.admin.users.list.queryOptions());
	const allRequestsQuery = useQuery(
		orpc.admin.requests.list.queryOptions({ input: { status: "all" } }),
	);

	const selected = requestQuery.data;
	const matchedUser =
		selected && usersQuery.data
			? findMatchingUser(usersQuery.data, selected.requesterExternalId)
			: undefined;

	const matchedUserQuery = useQuery({
		...orpc.admin.users.get.queryOptions({ input: { userId: matchedUser?.id ?? "" } }),
		enabled: matchedUser !== undefined,
	});
	const memoriesQuery = useQuery({
		...orpc.admin.memory.list.queryOptions({
			input: { limit: 4, subjectUserId: matchedUser?.id ?? "" },
		}),
		enabled: matchedUser !== undefined,
	});

	const invalidateAfterRespond = () =>
		Promise.all([
			queryClient.invalidateQueries({ queryKey: orpc.admin.requests.key() }),
			queryClient.invalidateQueries({ queryKey: orpc.admin.inbox.key() }),
			queryClient.invalidateQueries({ queryKey: orpc.admin.users.key() }),
			queryClient.invalidateQueries({ queryKey: orpc.admin.groups.key() }),
		]);

	const respond = useMutation(
		orpc.admin.requests.respond.mutationOptions({
			onError: (error) => {
				toast.error(m.toast_request_action_failed(), {
					description: errorMessage(error),
				});
			},
			onSuccess: async (updated) => {
				if (updated.status === "approved") {
					toast.success(m.toast_request_approved());
				} else if (updated.status === "rejected") {
					toast.success(m.toast_request_rejected());
				} else if (updated.status === "uncertain") {
					toast.info(m.toast_request_uncertain());
				} else {
					toast.error(
						m.toast_request_action_failed(),
						updated.errorMessage ? { description: updated.errorMessage } : undefined,
					);
				}
				setConfirmAction(null);
				setDeclineReasonOpen(false);
				await invalidateAfterRespond();
			},
		}),
	);

	const back = mobile
		? {
				label: m.shell_nav_contacts(),
				onBack: () => void navigate({ to: "/contacts" }),
			}
		: undefined;

	if (requestQuery.isPending) {
		return (
			<div className="flex h-full min-h-0 flex-col bg-background">
				<PageHeader title={m.shell_nav_contacts()} {...(back ? { back } : {})} />
				<div className="max-w-reading p-6 max-md:p-4">
					<Skeleton variant="form" count={4} />
				</div>
			</div>
		);
	}

	if (requestQuery.isError) {
		return (
			<div className="flex h-full min-h-0 flex-col bg-background">
				<PageHeader title={m.shell_nav_contacts()} {...(back ? { back } : {})} />
				<div className="grid flex-1 place-items-center p-6">
					<ErrorState
						variant="block"
						title={requestQuery.error.message}
						onRetry={() => void requestQuery.refetch()}
					/>
				</div>
			</div>
		);
	}

	if (selected === null || selected === undefined) {
		return (
			<div className="flex h-full min-h-0 flex-col bg-background">
				<PageHeader title={m.request_not_found()} {...(back ? { back } : {})} />
				<div className="grid flex-1 place-items-center p-6">
					<EmptyState
						icon={<Inbox aria-hidden="true" />}
						title={m.request_not_found()}
						description={m.requests_select_description()}
					/>
				</div>
			</div>
		);
	}

	const groups = groupsQuery.data ?? [];
	const displayName = resolveRequestDisplayName(selected);
	const kindLine = requestKindLine(selected, groups);
	const channelConnected = isRequestChannelConnected(
		diagnosticsQuery.data?.channels,
		selected.channelId,
	);
	const channelDisplayName = resolveChannelDisplayName(
		selected.channelId,
		diagnosticsQuery.data?.channels,
	);
	const canAct =
		selected.status === "pending" && channelConnected && !disconnected && !respond.isPending;

	const sharedGroups = matchedUserQuery.data?.groups ?? [];
	const sharedGroupsText =
		sharedGroups.length > 0
			? m.contacts_shared_groups({
					names: sharedGroups
						.map((group) => group.title)
						.join(getLocale() === "zh-cn" ? "、" : ", "),
				})
			: null;

	const requesterHistory = (allRequestsQuery.data ?? []).filter(
		(entry) => entry.requesterExternalId === selected.requesterExternalId,
	);

	const statusPresentation = statusFromContactRequest(selected.status);
	const resolvedDetails = [
		...(selected.resolvedAt
			? [
					{
						id: "resolved-at",
						label: m.request_resolved_at(),
						value: (
							<time dateTime={selected.resolvedAt} title={formatDateTime(selected.resolvedAt)}>
								{formatDateTime(selected.resolvedAt)}
							</time>
						),
					},
				]
			: []),
		...(selected.resolutionReason
			? [
					{
						id: "resolution-reason",
						label: m.request_reason(),
						value: selected.resolutionReason,
					},
				]
			: []),
	];

	return (
		<div className="flex h-full min-h-0 flex-col bg-background">
			<PageHeader
				title={displayName}
				meta={[
					m.contacts_request_header_meta({
						kind: kindLine,
						time: formatTimestamp(selected.createdAt),
					}),
				]}
				{...(back ? { back } : {})}
			/>

			<div className="min-h-0 flex-1 overflow-y-auto">
				<div className="flex max-w-reading flex-col gap-6 p-6 max-md:p-4">
					{selected.status === "pending" && !channelConnected ? (
						<Banner tone="warning" title={m.request_channel_offline()} />
					) : null}

					<section className="flex flex-col gap-4 rounded-xl border border-border bg-card p-5">
						<div className="flex min-w-0 items-center gap-3">
							<Avatar decorative name={displayName} size={48} />
							<div className="flex min-w-0 flex-col gap-0.5">
								<h2 className="text-lg font-semibold wrap-anywhere text-ink">{displayName}</h2>
								{sharedGroupsText ? (
									<p className="text-sm text-muted-foreground">{sharedGroupsText}</p>
								) : null}
							</div>
						</div>

						{selected.comment ? (
							<blockquote className="rounded-lg bg-sunk p-3 text-base wrap-anywhere whitespace-pre-wrap text-ink">
								{selected.comment}
							</blockquote>
						) : null}

						{selected.status === "pending" ? (
							<>
								<div className="flex flex-wrap items-center gap-2">
									<Button
										variant="primary"
										size="lg"
										className="max-md:h-11 max-md:w-full"
										disabled={!canAct}
										loading={respond.isPending && confirmAction === "approve"}
										onClick={() => setConfirmAction("approve")}
									>
										{respond.isPending && confirmAction === "approve"
											? m.request_in_flight()
											: m.request_approve()}
									</Button>
									<Button
										variant="secondary"
										size="lg"
										className="max-md:h-11 max-md:w-full"
										disabled={!canAct}
										loading={respond.isPending && confirmAction === "reject"}
										onClick={() => setConfirmAction("reject")}
									>
										{respond.isPending && confirmAction === "reject"
											? m.request_in_flight()
											: m.request_reject()}
									</Button>
									<TextLink
										disabled={!canAct}
										className="max-md:h-11"
										onClick={() => setDeclineReasonOpen(true)}
									>
										{m.contacts_decline_with_reason()}
									</TextLink>
								</div>
								{selected.kind === "friend" ? (
									<p className="text-xs text-muted-foreground">
										{m.contacts_friend_approval_note()}
									</p>
								) : null}
							</>
						) : (
							<div className="flex flex-col gap-3">
								<div>
									<StatusBadge
										state={statusPresentation.state}
										label={requestOutcomeLabel(selected.status)}
									/>
								</div>
								{selected.status === "uncertain" ? (
									<Banner tone="warning" title={m.toast_request_uncertain()} />
								) : null}
								{selected.status === "failed" && selected.errorMessage ? (
									<Banner tone="danger" title={selected.errorMessage} />
								) : null}
								{resolvedDetails.length > 0 ? <KeyValue items={resolvedDetails} /> : null}
							</div>
						)}
					</section>

					<RequestKnownSections
						displayName={displayName}
						groups={groups}
						historyError={allRequestsQuery.isError}
						matchedUser={matchedUser}
						matchedUserDetail={matchedUserQuery.data}
						matchedUserError={matchedUserQuery.isError}
						memories={memoriesQuery.data ?? []}
						memoriesError={memoriesQuery.isError}
						onRetryHistory={() => void allRequestsQuery.refetch()}
						onRetryMemories={() => void memoriesQuery.refetch()}
						onRetryUser={() => void matchedUserQuery.refetch()}
						requesterHistory={requesterHistory}
						selectedRequest={selected}
					/>
				</div>
			</div>

			<ConfirmDialog
				open={confirmAction !== null}
				onOpenChange={(open) => {
					if (!open) setConfirmAction(null);
				}}
				title={
					confirmAction === "reject"
						? m.contacts_confirm_reject_title({ name: displayName })
						: m.contacts_confirm_approve_title({ name: displayName })
				}
				description={
					confirmAction === "reject"
						? m.contacts_confirm_reject_body({ channel: channelDisplayName })
						: m.contacts_confirm_approve_body({ channel: channelDisplayName })
				}
				confirmLabel={
					respond.isPending
						? m.request_in_flight()
						: confirmAction === "reject"
							? m.contacts_confirm_reject_button()
							: m.contacts_confirm_approve_button()
				}
				tone={confirmAction === "reject" ? "danger" : "primary"}
				loading={respond.isPending}
				onConfirm={async () => {
					if (confirmAction === null) return;
					await respond.mutateAsync({
						action: confirmAction,
						requestId: selected.id,
					});
				}}
			/>

			<RequestDeclineDialog
				open={declineReasonOpen}
				onOpenChange={setDeclineReasonOpen}
				displayName={displayName}
				channelName={channelDisplayName}
				loading={respond.isPending}
				disabled={!canAct}
				onConfirm={(reason) => {
					respond.mutate({
						action: "reject",
						requestId: selected.id,
						...(reason.length === 0 ? {} : { reason }),
					});
				}}
			/>
		</div>
	);
}
