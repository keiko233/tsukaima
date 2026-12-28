"use client";

import { useMutation } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import type { InboxTaskItem, InboxVoiceItem } from "@tsukaima/contracts";
import { Button, CodeBlock, StatusBadge } from "@tsukaima/ui";
import { useEffect, useRef } from "react";
import { orpc } from "@/lib/api";
import { errorMessage, useToast } from "@/lib/toast";
import { useConnection } from "@/lib/use-event-stream";
import { m } from "@/paraglide/messages";
import { useInvalidateInbox, useNowTick } from "./inbox-data";
import {
	extractCommandString,
	formatInboxDuration,
	inboxContextShortLabel,
	inboxItemTitle,
	waitingDurationMs,
	type InboxKindFilter,
} from "./inbox-helpers";

type CompactCardItem =
	| (InboxTaskItem & { readonly kind: "approval" })
	| InboxVoiceItem;

function VoiceCompactCountdownCard({
	item,
	kindFilter,
	nowMs,
	onNavigate,
}: {
	readonly item: InboxVoiceItem;
	readonly kindFilter: InboxKindFilter;
	readonly nowMs: number;
	readonly onNavigate: () => void;
}) {
	const liveNowMs = useNowTick(1_000);
	const effectiveNow = Math.max(nowMs, liveNowMs);
	return (
		<CompactCardBody
			item={item}
			kindFilter={kindFilter}
			nowMs={effectiveNow}
			onNavigate={onNavigate}
		/>
	);
}

export function InboxCompactCard(props: {
	readonly item: CompactCardItem;
	readonly kindFilter: InboxKindFilter;
	readonly nowMs: number;
	readonly onNavigate: () => void;
}) {
	if (props.item.source === "voice") {
		return <VoiceCompactCountdownCard {...props} item={props.item} />;
	}
	return <CompactCardBody {...props} />;
}

function CompactCardBody({
	item,
	kindFilter,
	nowMs,
	onNavigate,
}: {
	readonly item: CompactCardItem;
	readonly kindFilter: InboxKindFilter;
	readonly nowMs: number;
	readonly onNavigate: () => void;
}) {
	const toast = useToast();
	const { disconnected } = useConnection();
	const invalidateInbox = useInvalidateInbox();
	const refreshedAfterExpiry = useRef(false);

	const taskMutation = useMutation(
		orpc.admin.tasks.supplyInput.mutationOptions({
			onError: (error, vars) => {
				toast.error(
					m.inbox_toast_action_failed({
						action: vars.approved ? m.inbox_action_allow_continue() : m.inbox_action_deny(),
					}),
					{ description: errorMessage(error) },
				);
			},
			onSuccess: async (_data, vars) => {
				toast.success(vars.approved ? m.inbox_toast_allowed() : m.inbox_toast_denied());
				await invalidateInbox();
			},
		}),
	);

	const voiceMutation = useMutation(
		orpc.admin.realtime.resolveApproval.mutationOptions({
			onError: (error, vars) => {
				toast.error(
					m.inbox_toast_action_failed({
						action: vars.decision === "approve" ? m.inbox_action_allow() : m.inbox_action_deny(),
					}),
					{ description: errorMessage(error) },
				);
			},
			onSuccess: async (_data, vars) => {
				toast.success(
					vars.decision === "approve" ? m.inbox_toast_allowed() : m.inbox_toast_denied(),
				);
				await invalidateInbox();
			},
		}),
	);

	const pending = taskMutation.isPending || voiceMutation.isPending;
	const expiresMs =
		item.source === "voice" && item.expiresAt !== null ? Date.parse(item.expiresAt) : Number.NaN;
	const hasExpiry = Number.isFinite(expiresMs);
	const remainingSeconds = hasExpiry ? Math.max(0, Math.ceil((expiresMs - nowMs) / 1_000)) : null;
	const isExpiredVoice = item.source === "voice" && hasExpiry && remainingSeconds === 0;

	useEffect(() => {
		if (!isExpiredVoice || refreshedAfterExpiry.current) return;
		refreshedAfterExpiry.current = true;
		void invalidateInbox();
	}, [invalidateInbox, isExpiredVoice]);

	const badgeLabel =
		item.source === "voice" && remainingSeconds !== null && !isExpiredVoice
			? m.inbox_voice_countdown({ seconds: remainingSeconds })
			: m.inbox_waiting({
					duration: formatInboxDuration(waitingDurationMs(item.since, nowMs)),
				});
	const contextText = inboxContextShortLabel(item.context);
	const title = inboxItemTitle(item);
	const description =
		item.source === "task"
			? item.inputRequest.prompt
			: item.call.toolName === "realtime_device_act"
				? item.call.arguments.intentSummary
				: m.inbox_voice_lead();
	const command = item.source === "task" ? extractCommandString(item.argsSummary) : null;
	const isNotResumable = item.source === "task" && !item.resumable;
	const canAct = !isExpiredVoice && !isNotResumable;
	const allowLabel =
		item.source === "task" ? m.inbox_action_allow_continue() : m.inbox_action_allow();

	const handleDecision = (allow: boolean) => {
		if (disconnected || pending || !canAct) return;
		if (item.source === "task") {
			taskMutation.mutate({ approved: allow, taskId: item.taskId });
		} else {
			voiceMutation.mutate({
				approvalId: item.approvalId,
				decision: allow ? "approve" : "deny",
			});
		}
	};

	const search = kindFilter === "all" ? {} : { kind: kindFilter };

	return (
		<article className="mx-4 mt-3 flex flex-col gap-2 rounded-xl border border-border bg-card p-4">
			<Link
				to="/inbox/$itemId"
				params={{ itemId: item.id }}
				search={search}
				onClick={onNavigate}
				className="flex flex-col gap-2 rounded-lg text-start focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring"
			>
				<div className="flex items-center justify-between gap-2">
					<StatusBadge state="wait" label={badgeLabel} />
					{contextText ? (
						<span className="min-w-0 truncate text-xs text-muted-foreground">{contextText}</span>
					) : null}
				</div>
				<div className="flex flex-col gap-1">
					<span className="text-lg font-semibold wrap-anywhere text-ink">{title}</span>
					<p className="line-clamp-2 text-base wrap-anywhere text-muted-foreground">
						{description}
					</p>
				</div>
			</Link>
			{command ? (
				<CodeBlock
					code={command}
					label={item.source === "task" ? item.toolName : item.call.toolName}
					copyable={false}
				/>
			) : null}
			{isExpiredVoice ? (
				<p className="text-sm text-muted-foreground">{m.inbox_voice_expired()}</p>
			) : isNotResumable ? (
				<p className="text-sm text-warning">{m.inbox_not_resumable()}</p>
			) : (
				<div className="flex items-center gap-2 pt-1">
					<div className="min-w-0 flex-1">
						<Button
							variant="secondary"
							size="lg"
							fullWidth
							className="h-11"
							disabled={disconnected || pending}
							onClick={() => handleDecision(false)}
						>
							{m.inbox_action_deny()}
						</Button>
					</div>
					<div className="min-w-0 flex-1">
						<Button
							variant="primary"
							size="lg"
							fullWidth
							className="h-11"
							loading={pending}
							disabled={disconnected}
							onClick={() => handleDecision(true)}
						>
							{allowLabel}
						</Button>
					</div>
				</div>
			)}
		</article>
	);
}
