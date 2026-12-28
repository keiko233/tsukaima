"use client";

import {
	Button,
	ConfirmDialog,
	Dialog,
	DialogContent,
	Field,
	Textarea,
} from "@tsukaima/ui";
import { useEffect, useState } from "react";
import { m } from "@/paraglide/messages";

/**
 * Decline-with-reason confirmation dialog (P-CT-03, P-CT-07).
 * Guards closing when the operator has typed a decline reason.
 */
export function RequestDeclineDialog({
	channelName,
	disabled,
	displayName,
	loading,
	onConfirm,
	onOpenChange,
	open,
}: {
	readonly channelName: string;
	readonly disabled: boolean;
	readonly displayName: string;
	readonly loading: boolean;
	readonly onConfirm: (reason: string) => void;
	readonly onOpenChange: (open: boolean) => void;
	readonly open: boolean;
}) {
	const [reason, setReason] = useState("");
	const [discardOpen, setDiscardOpen] = useState(false);

	useEffect(() => {
		if (!open) {
			setReason("");
			setDiscardOpen(false);
		}
	}, [open]);

	const attemptClose = () => {
		if (loading) return;
		if (reason.trim().length > 0) {
			setDiscardOpen(true);
			return;
		}
		onOpenChange(false);
	};

	return (
		<>
			<Dialog
				open={open}
				onOpenChange={(next) => {
					if (!next) {
						attemptClose();
						return;
					}
					onOpenChange(true);
				}}
			>
				<DialogContent
					title={m.contacts_confirm_reject_title({ name: displayName })}
					description={m.contacts_confirm_reject_body({ channel: channelName })}
					dismissible={!loading}
					footer={
						<>
							<Button variant="ghost" disabled={loading} onClick={attemptClose}>
								{m.cancel()}
							</Button>
							<Button
								variant="danger"
								filled
								loading={loading}
								disabled={disabled || loading}
								onClick={() => onConfirm(reason.trim())}
							>
								{loading ? m.request_in_flight() : m.contacts_confirm_reject_button()}
							</Button>
						</>
					}
				>
					<Field label={m.request_reason()}>
						<Textarea
							value={reason}
							onValueChange={setReason}
							maxLength={300}
							placeholder={m.contacts_reason_placeholder()}
							disabled={loading}
						/>
					</Field>
				</DialogContent>
			</Dialog>

			<ConfirmDialog
				open={discardOpen}
				onOpenChange={setDiscardOpen}
				title={m.contacts_discard_reason_title()}
				description={m.contacts_discard_reason_body()}
				confirmLabel={m.contacts_discard_reason_confirm()}
				tone="danger"
				labels={{ cancel: m.contacts_discard_reason_stay() }}
				onConfirm={() => {
					setDiscardOpen(false);
					setReason("");
					onOpenChange(false);
				}}
			/>
		</>
	);
}
