"use client";

import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Dialog, DialogContent, Field } from "@tsukaima/ui";
import { Inbox } from "lucide-react";
import { useState } from "react";
import { Button } from "@tsukaima/ui/components/button";
import { Input } from "@tsukaima/ui/components/input";
import { cn } from "@tsukaima/ui/lib/utils";
import { orpc } from "@/lib/api";
import { errorMessage, useToast } from "@/lib/toast";
import { m } from "@/paraglide/messages";
import { formatDateTime } from "../lib/format";
import { Avatar, ErrorState } from "@tsukaima/ui";
import { requestKindLabel, requestStatusLabel } from "../shell/request-meta";
import {
	DetailField,
	DetailSection,
	DirectoryDetailPage,
	DirectoryEmptyState,
} from "./directory-page";

type RequestStatus = "pending" | "approved" | "rejected" | "failed" | "uncertain";

function statusInkClass(status: RequestStatus): string {
	switch (status) {
		case "failed":
			return "text-destructive";
		case "uncertain":
			return "text-warning";
		default:
			return "text-muted-foreground";
	}
}

export function RequestDetailPage({ requestId }: { requestId: string }) {
	const toast = useToast();
	const queryClient = useQueryClient();
	const [pendingAction, setPendingAction] = useState<"approve" | "reject" | null>(null);
	const [reason, setReason] = useState("");
	const request = useQuery(orpc.admin.requests.get.queryOptions({ input: { requestId } }));
	const diagnostics = useQuery(orpc.admin.diagnostics.status.queryOptions());
	const respond = useMutation(
		orpc.admin.requests.respond.mutationOptions({
			onError: (error) =>
				toast.error(m.toast_request_action_failed(), {
					description: errorMessage(error),
				}),
			onSuccess: async (updated) => {
				if (updated.status === "approved") toast.success(m.toast_request_approved());
				else if (updated.status === "rejected") toast.success(m.toast_request_rejected());
				else if (updated.status === "uncertain") toast.info(m.toast_request_uncertain());
				else {
					toast.error(m.toast_request_action_failed(), {
						description: updated.errorMessage,
					});
				}
				setPendingAction(null);
				setReason("");
				await queryClient.invalidateQueries({ queryKey: orpc.admin.requests.key() });
			},
		}),
	);

	if (request.isPending) {
		return (
			<div className="grid h-full place-items-center text-xs text-muted-foreground">
				{m.loading()}
			</div>
		);
	}
	if (request.isError) {
		return (
			<div className="grid h-full place-items-center">
				<ErrorState
					variant="row"
					title={request.error.message}
					onRetry={() => void request.refetch()}
				/>
			</div>
		);
	}
	const selected = request.data;
	if (selected === null || selected === undefined) {
		return (
			<DirectoryEmptyState
				description={m.requests_select_description()}
				icon={Inbox}
				title={m.request_not_found()}
			/>
		);
	}

	const connected = diagnostics.data?.channels.some((channel) => channel.connected) ?? false;
	const displayName = selected.requesterDisplayName ?? selected.requesterExternalId;

	return (
		<DirectoryDetailPage
			leading={<Avatar decorative size={40} name={displayName} />}
			subtitle={requestKindLabel(selected.kind)}
			title={displayName}
			footer={
				selected.status === "pending" && connected ? (
					<>
						<Button variant="primary" size="sm" className="flex-1" onClick={() => setPendingAction("approve")}>
							{m.request_approve()}
						</Button>
						<Button size="sm" variant="secondary" className="flex-1" onClick={() => setPendingAction("reject")}>
							{m.request_reject()}
						</Button>
					</>
				) : undefined
			}
			trailing={
				selected.status === "pending" || selected.status === "approved" ? undefined : (
					<span className={cn("shrink-0 text-xs", statusInkClass(selected.status))}>
						{requestStatusLabel(selected.status)}
					</span>
				)
			}
		>
			<DetailSection title={m.request_detail()}>
				<DetailField label={m.request_requester()} mono value={selected.requesterExternalId} />
				{selected.groupExternalId ? (
					<DetailField label={m.request_group()} mono value={selected.groupExternalId} />
				) : null}
				<DetailField label={m.request_time()} value={formatDateTime(selected.createdAt)} />
				{selected.resolvedAt ? (
					<DetailField
						label={m.request_resolved_at()}
						value={formatDateTime(selected.resolvedAt)}
					/>
				) : null}
				{selected.resolutionReason ? (
					<DetailField label={m.request_reason()} value={selected.resolutionReason} />
				) : null}
			</DetailSection>

			{selected.comment ? (
				<DetailSection title={m.request_comment()}>
					<p className="py-1.5 text-sm leading-6 whitespace-pre-wrap text-ink">
						{selected.comment}
					</p>
				</DetailSection>
			) : null}

			{selected.errorMessage ? (
				<p className="text-xs leading-6 text-destructive">
					{selected.errorMessage}
				</p>
			) : null}

			{selected.status === "pending" ? (
				connected ? null : (
					<p className="text-xs leading-5 text-warning">{m.request_channel_offline()}</p>
				)
			) : (
				<p className="text-xs text-muted-foreground">{m.request_already_handled()}</p>
			)}

			<Dialog
				open={pendingAction !== null}
				onOpenChange={(open) => {
					if (!open) setPendingAction(null);
				}}
			>
				<DialogContent
					title={m.request_confirm_title()}
					description={m.request_confirm_description()}
					dismissible={!respond.isPending}
					footer={
						<>
							<Button variant="ghost" size="sm" onClick={() => setPendingAction(null)}>
								{m.cancel()}
							</Button>
							<Button
								size="sm"
								variant={pendingAction === "reject" ? "secondary" : "primary"}
								loading={respond.isPending}
								disabled={respond.isPending || pendingAction === null}
								onClick={() => {
									if (pendingAction === null) return;
									respond.mutate({
										action: pendingAction,
										requestId: selected.id,
										...(reason.trim().length === 0 ? {} : { reason: reason.trim() }),
									});
								}}
							>
								{respond.isPending
									? m.request_in_flight()
									: pendingAction === "reject"
										? m.request_reject()
										: m.request_approve()}
							</Button>
						</>
					}
				>
					<div className="space-y-1 rounded-md bg-sunk px-2.5 py-1.5 text-xs">
						<div className="flex justify-between gap-3">
							<span className="text-muted-foreground">{m.request_requester()}</span>
							<span>{displayName}</span>
						</div>
						{selected.groupExternalId ? (
							<div className="flex justify-between gap-3">
								<span className="text-muted-foreground">{m.request_group()}</span>
								<span className="font-mono">{selected.groupExternalId}</span>
							</div>
						) : null}
					</div>
					<Field label={m.request_reason()}>
						<Input value={reason} onValueChange={setReason} maxLength={300} />
					</Field>
				</DialogContent>
			</Dialog>
		</DirectoryDetailPage>
	);
}
