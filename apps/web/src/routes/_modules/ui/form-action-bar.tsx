"use client";

import type { ReactNode } from "react";
import { Button } from "@tsukaima/ui/components/motion/button";
import { cn } from "@tsukaima/ui/lib/utils";
import { m } from "@/paraglide/messages";

/**
 * Shared save bar for settings forms: it sticks to the bottom of the scroll area while a
 * draft is dirty, states that there are unsaved changes, and keeps Save inert until there
 * is something to save.
 */
export function FormActionBar({
	children,
	dirty,
	dirtyLabel,
	onDiscard,
	discardDisabled = false,
	saving = false,
	saveDisabled = false,
	saveLabel,
	onSave,
	className,
}: {
	readonly children?: ReactNode;
	readonly className?: string;
	readonly dirty: boolean;
	readonly dirtyLabel?: string;
	readonly discardDisabled?: boolean;
	readonly onDiscard?: () => void;
	readonly onSave: () => void;
	readonly saveDisabled?: boolean;
	readonly saveLabel?: string;
	readonly saving?: boolean;
}) {
	return (
		<div
			className={cn(
				"flex flex-wrap items-center justify-between gap-2 py-3",
				dirty && "sticky bottom-0 z-10 border-t border-border bg-background",
				className,
			)}
		>
			<span aria-live="polite" className="text-xs text-warning">
				{dirty ? (dirtyLabel ?? m.settings_unsaved_changes()) : null}
			</span>
			<div className="flex flex-wrap items-center justify-end gap-1.5">
				{children}
				{dirty && onDiscard !== undefined ? (
					<Button
						type="button"
						variant="ghost"
						size="sm"
						disabled={saving || discardDisabled}
						onClick={onDiscard}
					>
						{m.policy_reset_draft()}
					</Button>
				) : null}
				<Button
					type="button"
					size="sm"
					disabled={!dirty || saving || saveDisabled}
					loading={saving}
					onClick={onSave}
				>
					{saveLabel ?? m.save()}
				</Button>
			</div>
		</div>
	);
}
