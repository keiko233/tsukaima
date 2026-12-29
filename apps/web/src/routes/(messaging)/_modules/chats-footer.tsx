"use client";

import { Eye, RotateCcw, Square } from "lucide-react";
import { Button } from "@tsukaima/ui";
import { m } from "@/paraglide/messages";

export function ChatsFooter({
	kind,
	externalEligible,
	channelConnected,
	archived,
	active,
	disabled,
	onAbort,
	onRestore,
}: {
	readonly kind: "private" | "group" | "webui" | "workspace" | "goal" | "task" | "plugin";
	readonly externalEligible: boolean;
	readonly channelConnected: boolean;
	readonly archived: boolean;
	readonly active: boolean;
	readonly disabled: boolean;
	readonly onAbort: () => void;
	readonly onRestore: () => void;
}) {
	const text = archived
		? m.session_archived_notice()
		: externalEligible && !channelConnected
			? m.chats_footer_offline()
			: kind === "group"
				? m.chats_footer_group()
				: kind === "private"
					? m.chats_footer_private()
					: m.chats_footer_local();

	return (
		<footer className="flex min-h-12 shrink-0 items-center justify-between gap-3 border-t border-border bg-background px-6 py-2 max-md:min-h-11 max-md:px-4">
			<div className="flex min-w-0 items-center gap-2 text-xs text-muted-foreground">
				<Eye aria-hidden="true" className="size-4 shrink-0" />
				<span className="min-w-0 wrap-anywhere leading-4 max-md:line-clamp-2">{text}</span>
			</div>
			<div className="flex shrink-0 items-center gap-2">
				{archived ? (
					<Button
						size="sm"
						variant="secondary"
						disabled={disabled}
						leadingIcon={<RotateCcw aria-hidden="true" />}
						onClick={onRestore}
					>
						{m.chats_footer_restore()}
					</Button>
				) : active ? (
					<Button
						size="sm"
						variant="secondary"
						disabled={disabled}
						leadingIcon={<Square aria-hidden="true" />}
						onClick={onAbort}
					>
						{m.command_abort_action()}
					</Button>
				) : null}
			</div>
		</footer>
	);
}
