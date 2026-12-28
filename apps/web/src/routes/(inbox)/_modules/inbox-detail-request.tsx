"use client";

import { useMutation } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import type { InboxRequestItem } from "@tsukaima/contracts";
import {
	Avatar,
	Banner,
	Button,
	ConfirmDialog,
	Field,
	KeyValue,
	Textarea,
	type PageHeaderAction,
} from "@tsukaima/ui";
import { ArrowUpRight } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { orpc } from "@/lib/api";
import { errorMessage, useToast } from "@/lib/toast";
import { useConnection } from "@/lib/use-event-stream";
import { m } from "@/paraglide/messages";
import { formatDateTime } from "../../_modules/lib/format";
import { useInvalidateInbox } from "./inbox-data";
import { InboxDetailShell, InboxShortcutHints } from "./inbox-detail-shared";
import { clearTextDraft, getTextDraft, setTextDraft } from "./inbox-draft-store";
import type { InboxDetailActionHandlers } from "./inbox-detail-task";
import {
	formatInboxDuration,
	inboxItemTitle,
	requestDisplayName,
	requestKindLabel,
	waitingDurationMs,
	type InboxKindFilter,
} from "./inbox-helpers";

export function InboxDetailRequest({
	focusHeadingToken,
	item,
	kindFilter,
	nowMs,
	onAnswered,
	registerHandlers,
}: {
	readonly focusHeadingToken?: string;
	readonly item: InboxRequestItem;
	readonly kindFilter: InboxKindFilter;
	readonly nowMs: number;
	readonly onAnswered: (answeredId: string) => void;
} & InboxDetailActionHandlers) {
	const toast = useToast();
	const { disconnected } = useConnection();
	const invalidateInbox = useInvalidateInbox();
	const draftKey = `request-reason:${item.id}`;
	const itemId = item.id;
	const mountedRef = useRef(true);
	useEffect(() => {
		mountedRef.current = true;
		return () => {
			mountedRef.current = false;
		};
	}, []);
	const [reason, setReason] = useState(() => getTextDraft(draftKey));
	const [pendingAction, setPendingAction] = useState<"approve" | "reject" | null>(null);

	useEffect(() => {
		setReason(getTextDraft(draftKey));
		setPendingAction(null);
	}, [draftKey]);

	const respond = useMutation(
		orpc.admin.requests.respond.mutationOptions({
			onError: (error, vars) => {
				toast.error(
					m.inbox_toast_action_failed({
						action: vars.action === "approve" ? m.inbox_action_approve() : m.inbox_action_reject(),
					}),
					{ description: errorMessage(error) },
				);
			},
			onSuccess: async (updated) => {
				if (mountedRef.current) setPendingAction(null);
				if (updated.status === "approved") {
					toast.success(m.inbox_toast_allowed());
					if (mountedRef.current) setReason("");
					clearTextDraft(draftKey);
					await invalidateInbox();
					if (mountedRef.current) onAnswered(itemId);
					return;
				}
				if (updated.status === "rejected") {
					toast.success(m.inbox_toast_denied());
					if (mountedRef.current) setReason("");
					clearTextDraft(draftKey);
					await invalidateInbox();
					if (mountedRef.current) onAnswered(itemId);
					return;
				}
				if (updated.status === "uncertain") {
					toast.info(m.inbox_request_uncertain());
					clearTextDraft(draftKey);
					await invalidateInbox();
					if (mountedRef.current) onAnswered(itemId);
					return;
				}
				toast.error(
					m.inbox_toast_action_failed({ action: m.inbox_action_approve() }),
					...(updated.errorMessage ? [{ description: updated.errorMessage }] : []),
				);
				await invalidateInbox();
			},
		}),
	);

	const canAct = item.channelConnected && !disconnected && !respond.isPending;
	const name = requestDisplayName(item.request);
	const waitDuration = formatInboxDuration(waitingDurationMs(item.since, nowMs));

	useEffect(() => {
		if (!registerHandlers) return;
		if (!item.channelConnected) {
			registerHandlers({});
			return;
		}
		registerHandlers({
			onAllow: () => {
				if (canAct) setPendingAction("approve");
			},
			onDeny: () => {
				if (canAct) setPendingAction("reject");
			},
		});
	});

	const headerActions: PageHeaderAction[] = [
		{
			id: "open-contact",
			label: m.inbox_open_contact(),
			icon: <ArrowUpRight aria-hidden="true" />,
			render: (
				<Link
					to="/contacts/requests/$requestId"
					params={{ requestId: item.request.id }}
				/>
			),
		},
	];

	const keyValues = [
		{
			id: "account",
			label: m.inbox_request_field_account(),
			value: item.request.requesterExternalId,
			mono: true,
		},
		...(item.request.groupExternalId
			? [
					{
						id: "group",
						label: m.inbox_request_field_group(),
						value: item.request.groupExternalId,
						mono: true,
					},
				]
			: []),
		{
			id: "time",
			label: m.inbox_request_field_time(),
			value: formatDateTime(item.request.createdAt),
		},
	];

	return (
		<InboxDetailShell
			title={inboxItemTitle(item)}
			meta={[requestKindLabel(item.request.kind), m.inbox_waiting({ duration: waitDuration })]}
			actions={headerActions}
			kindFilter={kindFilter}
			{...(focusHeadingToken === undefined ? {} : { focusHeadingToken })}
		>
			{!item.channelConnected ? (
				<Banner tone="warning" title={m.inbox_channel_offline()} />
			) : null}

			<div className="flex items-center gap-3">
				<Avatar decorative name={name} size={40} />
				<div className="flex min-w-0 flex-col">
					<span className="truncate text-lg font-semibold text-ink">{name}</span>
					<span className="text-sm text-muted-foreground">{requestKindLabel(item.request.kind)}</span>
				</div>
			</div>

			{item.request.comment ? (
				<blockquote className="rounded-md bg-sunk p-3 text-base whitespace-pre-wrap wrap-anywhere text-ink-soft">
					{item.request.comment}
				</blockquote>
			) : null}

			<KeyValue items={keyValues} />

			<Field label={m.inbox_request_field_reason()}>
				<Textarea
					value={reason}
					onValueChange={(next) => {
						setReason(next);
						setTextDraft(draftKey, next);
					}}
					maxLength={300}
					placeholder={m.inbox_request_reason_placeholder()}
					disabled={respond.isPending}
				/>
			</Field>

			<div className="flex flex-wrap items-center gap-2">
				<Button
					variant="primary"
					size="lg"
					className="max-md:h-11 max-md:w-full"
					disabled={!canAct}
					onClick={() => setPendingAction("approve")}
				>
					{m.inbox_action_approve()}
				</Button>
				<Button
					variant="danger"
					size="lg"
					className="max-md:h-11 max-md:w-full"
					disabled={!canAct}
					onClick={() => setPendingAction("reject")}
				>
					{m.inbox_action_reject()}
				</Button>
				<InboxShortcutHints
					showAllow={item.channelConnected}
					showDeny={item.channelConnected}
					allowLabel={m.inbox_hint_approve()}
				/>
			</div>

			<ConfirmDialog
				open={pendingAction !== null}
				onOpenChange={(open) => {
					if (!open) setPendingAction(null);
				}}
				title={
					pendingAction === "reject"
						? m.inbox_confirm_reject_title({ name })
						: m.inbox_confirm_approve_title({ name })
				}
				description={
					pendingAction === "reject"
						? m.inbox_confirm_reject_body({ channel: item.request.channelId })
						: m.inbox_confirm_approve_body({ channel: item.request.channelId })
				}
				confirmLabel={
					pendingAction === "reject"
						? m.inbox_confirm_reject_button()
						: m.inbox_confirm_approve_button()
				}
				confirmDisabled={disconnected}
				tone={pendingAction === "reject" ? "danger" : "primary"}
				loading={respond.isPending}
				onConfirm={async () => {
					if (pendingAction === null) return;
					const trimmed = reason.trim();
					await respond.mutateAsync({
						action: pendingAction,
						requestId: item.request.id,
						...(trimmed.length === 0 ? {} : { reason: trimmed }),
					});
				}}
			/>
		</InboxDetailShell>
	);
}
