"use client";

import { useMutation } from "@tanstack/react-query";
import { Link } from "@tanstack/react-router";
import type { InboxUpgradeItem } from "@tsukaima/contracts";
import { Button, ConfirmDialog, KeyValue, type PageHeaderAction } from "@tsukaima/ui";
import { ArrowUpRight } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { orpc } from "@/lib/api";
import { errorMessage, useToast } from "@/lib/toast";
import { useConnection } from "@/lib/use-event-stream";
import { m } from "@/paraglide/messages";
import { useInvalidateInbox } from "./inbox-data";
import { InboxDetailShell } from "./inbox-detail-shared";
import type { InboxDetailActionHandlers } from "./inbox-detail-task";
import {
	formatInboxDuration,
	inboxItemTitle,
	upgradeModeLabel,
	waitingDurationMs,
	type InboxKindFilter,
} from "./inbox-helpers";

export function InboxDetailUpgrade({
	focusHeadingToken,
	item,
	kindFilter,
	nowMs,
	onAnswered,
	registerHandlers,
}: {
	readonly focusHeadingToken?: string;
	readonly item: InboxUpgradeItem;
	readonly kindFilter: InboxKindFilter;
	readonly nowMs: number;
	readonly onAnswered: (answeredId: string) => void;
} & InboxDetailActionHandlers) {
	const toast = useToast();
	const { disconnected } = useConnection();
	const invalidateInbox = useInvalidateInbox();
	const [confirmOpen, setConfirmOpen] = useState(false);
	const itemId = item.id;
	const mountedRef = useRef(true);
	useEffect(() => {
		mountedRef.current = true;
		return () => {
			mountedRef.current = false;
		};
	}, []);

	useEffect(() => {
		registerHandlers?.({});
	});

	const finalize = useMutation(
		orpc.admin.upgrade.finalize.mutationOptions({
			onError: (error) => {
				toast.error(m.inbox_toast_action_failed({ action: m.inbox_action_upgrade_restart() }), {
					description: errorMessage(error),
				});
			},
			onSuccess: async () => {
				toast.success(m.inbox_toast_upgrade_started());
				if (mountedRef.current) setConfirmOpen(false);
				await invalidateInbox();
				if (mountedRef.current) onAnswered(itemId);
			},
		}),
	);

	const waitDuration = formatInboxDuration(waitingDurationMs(item.since, nowMs));
	const headerActions: PageHeaderAction[] = [
		{
			id: "open-updates",
			label: m.inbox_open_updates(),
			icon: <ArrowUpRight aria-hidden="true" />,
			render: <Link to="/settings/system" />,
		},
	];

	return (
		<InboxDetailShell
			title={inboxItemTitle(item)}
			meta={[m.inbox_waiting({ duration: waitDuration })]}
			actions={headerActions}
			kindFilter={kindFilter}
			{...(focusHeadingToken === undefined ? {} : { focusHeadingToken })}
		>
			<p className="text-lg font-semibold text-ink">
				{m.inbox_upgrade_lead({ version: item.upgrade.targetVersion })}
			</p>

			<KeyValue
				items={[
					{
						id: "current",
						label: m.inbox_upgrade_field_current(),
						value: item.upgrade.currentVersion,
						mono: true,
					},
					{
						id: "target",
						label: m.inbox_upgrade_field_target(),
						value: item.upgrade.targetVersion,
						mono: true,
					},
					{
						id: "mode",
						label: m.inbox_upgrade_field_mode(),
						value: upgradeModeLabel(item.upgrade.mode),
					},
				]}
			/>

			<div>
				<Button
					variant="primary"
					size="lg"
					className="max-md:h-11 max-md:w-full"
					disabled={disconnected || finalize.isPending}
					onClick={() => setConfirmOpen(true)}
				>
					{m.inbox_action_upgrade_restart()}
				</Button>
			</div>

			<ConfirmDialog
				open={confirmOpen}
				onOpenChange={setConfirmOpen}
				title={m.inbox_confirm_upgrade_title({ version: item.upgrade.targetVersion })}
				description={m.inbox_confirm_upgrade_body()}
				confirmLabel={m.inbox_action_upgrade_restart()}
				confirmDisabled={disconnected}
				tone="primary"
				loading={finalize.isPending}
				onConfirm={async () => {
					await finalize.mutateAsync({ upgradeId: item.upgrade.id });
				}}
			/>
		</InboxDetailShell>
	);
}
