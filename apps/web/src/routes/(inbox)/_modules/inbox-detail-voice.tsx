"use client";

import { useMutation } from "@tanstack/react-query";
import type { InboxVoiceItem } from "@tsukaima/contracts";
import { Button, CodeBlock } from "@tsukaima/ui";
import { useEffect, useRef } from "react";
import { orpc } from "@/lib/api";
import { errorMessage, useToast } from "@/lib/toast";
import { useConnection } from "@/lib/use-event-stream";
import { m } from "@/paraglide/messages";
import { useInvalidateInbox, useNowTick } from "./inbox-data";
import { InboxDetailShell, InboxShortcutHints } from "./inbox-detail-shared";
import type { InboxDetailActionHandlers } from "./inbox-detail-task";
import {
	formatInboxDuration,
	inboxItemTitle,
	waitingDurationMs,
	type InboxKindFilter,
} from "./inbox-helpers";

export function InboxDetailVoice({
	focusHeadingToken,
	item,
	kindFilter,
	onAnswered,
	registerHandlers,
}: {
	readonly focusHeadingToken?: string;
	readonly item: InboxVoiceItem;
	readonly kindFilter: InboxKindFilter;
	readonly onAnswered: (answeredId: string) => void;
} & InboxDetailActionHandlers) {
	const toast = useToast();
	const { disconnected } = useConnection();
	const invalidateInbox = useInvalidateInbox();
	const nowMs = useNowTick(1_000);
	const refreshedAfterExpiry = useRef(false);
	const mountedRef = useRef(true);
	const itemId = item.id;
	useEffect(() => {
		mountedRef.current = true;
		return () => {
			mountedRef.current = false;
		};
	}, []);

	const expiresMs = item.expiresAt !== null ? Date.parse(item.expiresAt) : Number.NaN;
	const hasExpiry = Number.isFinite(expiresMs);
	const remainingSeconds = hasExpiry ? Math.max(0, Math.ceil((expiresMs - nowMs) / 1_000)) : null;
	const expired = hasExpiry && remainingSeconds === 0;

	useEffect(() => {
		if (!expired || refreshedAfterExpiry.current) return;
		refreshedAfterExpiry.current = true;
		void invalidateInbox();
	}, [expired, invalidateInbox]);

	const resolve = useMutation(
		orpc.admin.realtime.resolveApproval.mutationOptions({
			onError: (error, vars) => {
				const action = vars.decision === "approve" ? m.inbox_action_allow() : m.inbox_action_deny();
				toast.error(m.inbox_toast_action_failed({ action }), {
					description: errorMessage(error),
				});
			},
			onSuccess: async (_data, vars) => {
				toast.success(
					vars.decision === "approve" ? m.inbox_toast_allowed() : m.inbox_toast_denied(),
				);
				await invalidateInbox();
				if (mountedRef.current) onAnswered(itemId);
			},
		}),
	);

	const decide = (decision: "approve" | "deny") => {
		if (disconnected || resolve.isPending || expired) return;
		resolve.mutate({ approvalId: item.approvalId, decision });
	};

	useEffect(() => {
		if (!registerHandlers) return;
		if (expired) {
			registerHandlers({});
			return;
		}
		registerHandlers({
			onAllow: () => decide("approve"),
			onDeny: () => decide("deny"),
		});
	});

	let argsJson = "";
	try {
		argsJson = JSON.stringify(item.call.arguments, null, 2);
	} catch {
		argsJson = String(item.call.arguments);
	}

	const waitDuration = formatInboxDuration(waitingDurationMs(item.since, nowMs));

	return (
		<InboxDetailShell
			title={inboxItemTitle(item)}
			meta={[
				m.inbox_waiting({ duration: waitDuration }),
				...(remainingSeconds !== null && !expired
					? [
							<span key="countdown" className="tabular-nums">
								{m.inbox_voice_countdown({ seconds: remainingSeconds })}
							</span>,
						]
					: []),
			]}
			kindFilter={kindFilter}
			{...(focusHeadingToken === undefined ? {} : { focusHeadingToken })}
		>
			<p className="text-lg font-semibold text-ink">{m.inbox_voice_lead()}</p>

			<section className="flex flex-col gap-2">
				<h2 className="text-sm font-semibold text-ink">{m.inbox_block_what_will_run()}</h2>
				<CodeBlock code={argsJson} label={item.call.toolName} />
			</section>

			{expired ? (
				<p className="text-base text-muted-foreground">{m.inbox_voice_expired()}</p>
			) : (
				<div className="flex flex-wrap items-center gap-2">
					<Button
						variant="primary"
						size="lg"
						className="max-md:h-11 max-md:w-full"
						loading={resolve.isPending && resolve.variables?.decision === "approve"}
						disabled={disconnected || resolve.isPending}
						onClick={() => decide("approve")}
					>
						{m.inbox_action_allow()}
					</Button>
					<Button
						variant="danger"
						size="lg"
						className="max-md:h-11 max-md:w-full"
						loading={resolve.isPending && resolve.variables?.decision === "deny"}
						disabled={disconnected || resolve.isPending}
						onClick={() => decide("deny")}
					>
						{m.inbox_action_deny()}
					</Button>
					<InboxShortcutHints showAllow showDeny />
				</div>
			)}
		</InboxDetailShell>
	);
}
