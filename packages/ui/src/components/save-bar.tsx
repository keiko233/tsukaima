"use client";

import { useEffect, type ReactNode } from "react";
import { useMessages } from "../lib/i18n.tsx";
import { cn } from "../lib/utils.ts";
import { Button } from "./button.tsx";
import { useUnsavedChanges } from "./unsaved-changes.tsx";

export const saveBarMessages = {
	unsaved: "{count} unsaved",
	invalid: "{count} need attention",
	save: "Save",
	discard: "Discard",
};

export type SaveBarMessages = typeof saveBarMessages;

export interface SaveBarProps {
	dirtyCount: number;
	message?: ReactNode;
	saveLabel?: string;
	saving?: boolean;
	invalid?: boolean;
	invalidCount?: number;
	name?: string;
	onSave: () => void | Promise<boolean | void>;
	onDiscard: () => void;
	labels?: Partial<SaveBarMessages>;
	className?: string;
}

export function isSaveShortcut(event: {
	key: string;
	ctrlKey: boolean;
	metaKey: boolean;
	altKey: boolean;
	shiftKey: boolean;
}): boolean {
	return (
		(event.ctrlKey || event.metaKey) &&
		!event.altKey &&
		!event.shiftKey &&
		event.key.toLowerCase() === "s"
	);
}

export function SaveBar({
	dirtyCount,
	message,
	saveLabel,
	saving = false,
	invalid = false,
	invalidCount,
	name,
	onSave,
	onDiscard,
	labels,
	className,
}: SaveBarProps) {
	const t = useMessages("saveBar", saveBarMessages, labels);
	const visible = dirtyCount > 0;

	useUnsavedChanges({
		dirty: visible && name !== undefined,
		name: name ?? "",
		count: dirtyCount,
		save: async () => {
			if (invalid) return false;
			const result = await onSave();
			return result !== false;
		},
		discard: onDiscard,
	});

	useEffect(() => {
		if (!visible || typeof window === "undefined") return;
		const onKeyDown = (event: KeyboardEvent) => {
			if (!isSaveShortcut(event)) return;
			event.preventDefault();
			if (!saving && !invalid) void onSave();
		};
		window.addEventListener("keydown", onKeyDown);
		return () => window.removeEventListener("keydown", onKeyDown);
	}, [invalid, onSave, saving, visible]);

	if (!visible) return null;

	const resolvedMessage =
		message ??
		(invalid && invalidCount !== undefined && invalidCount > 0
			? t("invalid", { count: invalidCount })
			: t("unsaved", { count: dirtyCount }));

	return (
		<div
			data-slot="save-bar"
			className={cn(
				"sticky bottom-0 z-10 flex flex-wrap items-center justify-between gap-3 border-t border-border bg-card px-4 py-3",
				className,
			)}
		>
			<div aria-live="polite" className="flex min-w-0 items-center gap-2 text-sm text-ink">
				<span aria-hidden="true" className="size-1.5 shrink-0 rounded-full bg-accent-ink" />
				<span className="truncate">{resolvedMessage}</span>
			</div>
			<div className="flex shrink-0 items-center gap-2">
				<Button variant="ghost" disabled={saving} onClick={onDiscard}>
					{t("discard")}
				</Button>
				<Button
					variant="primary"
					loading={saving}
					disabled={invalid || saving}
					onClick={() => void onSave()}
				>
					{saveLabel ?? t("save")}
				</Button>
			</div>
		</div>
	);
}
