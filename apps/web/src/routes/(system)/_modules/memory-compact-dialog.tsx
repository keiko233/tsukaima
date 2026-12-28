"use client";

import {
	Button,
	Dialog,
	DialogContent,
	Field,
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "@tsukaima/ui";
import { m } from "@/paraglide/messages";

export function MemoryCompactDialog({
	open,
	onOpenChange,
	sessionId,
	onSessionIdChange,
	options,
	pending,
	disconnected,
	onConfirm,
}: {
	readonly open: boolean;
	readonly onOpenChange: (open: boolean) => void;
	readonly sessionId: string;
	readonly onSessionIdChange: (value: string) => void;
	readonly options: readonly { readonly id: string; readonly label: string }[];
	readonly pending: boolean;
	readonly disconnected: boolean;
	readonly onConfirm: () => void;
}) {
	return (
		<Dialog open={open} onOpenChange={onOpenChange}>
			<DialogContent
				title={m.library_memories_compact_title()}
				dismissible={!pending}
				footer={
					<>
						<Button variant="ghost" disabled={pending} onClick={() => onOpenChange(false)}>
							{m.cancel()}
						</Button>
						<Button
							variant="primary"
							loading={pending}
							disabled={disconnected || sessionId.trim() === ""}
							onClick={onConfirm}
						>
							{m.library_memories_compact_confirm()}
						</Button>
					</>
				}
			>
				<Field label={m.library_memories_compact_session_label()}>
					<Select value={sessionId} onValueChange={onSessionIdChange}>
						<SelectTrigger
							aria-label={m.library_memories_compact_session_label()}
							placeholder={m.library_memories_compact_session_placeholder()}
						>
							<SelectValue placeholder={m.library_memories_compact_session_placeholder()} />
						</SelectTrigger>
						<SelectContent>
							{options.map((option) => (
								<SelectItem key={option.id} value={option.id} label={option.label}>
									{option.label}
								</SelectItem>
							))}
						</SelectContent>
					</Select>
				</Field>
			</DialogContent>
		</Dialog>
	);
}
