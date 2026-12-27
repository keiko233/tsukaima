"use client";

import { Button } from "@tsukaima/ui/components/motion/button";
import { m } from "@/paraglide/messages";
import { Modal, ModalActions } from "./modal";

export function ConfirmDialog({
	actionLabel,
	description,
	loading = false,
	onConfirm,
	onOpenChange,
	open,
	title,
}: {
	actionLabel: string;
	description: string;
	loading?: boolean;
	onConfirm: () => void;
	onOpenChange: (open: boolean) => void;
	open: boolean;
	title: string;
}) {
	return (
		<Modal open={open} onOpenChange={onOpenChange} title={title} description={description}>
			<ModalActions>
				<Button
					type="button"
					size="sm"
					variant="ghost"
					disabled={loading}
					onClick={() => onOpenChange(false)}
				>
					{m.cancel()}
				</Button>
				<Button type="button" size="sm" variant="danger" loading={loading} onClick={onConfirm}>
					{actionLabel}
				</Button>
			</ModalActions>
		</Modal>
	);
}
