"use client";

import { useEffect, useId, useRef, type ReactNode } from "react";
import { usePublishBottomChromeHeight } from "../lib/bottom-chrome.ts";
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

interface SaveBarBaseProps {
	dirtyCount: number;
	message?: ReactNode;
	saveLabel?: string;
	saving?: boolean;
	disabled?: boolean;
	invalid?: boolean;
	invalidCount?: number;
	onDiscard: () => void;
	labels?: Partial<SaveBarMessages>;
	className?: string;
}

export type SaveBarProps =
	| (SaveBarBaseProps & { name: string; onSave: () => Promise<boolean> })
	| (SaveBarBaseProps & { name?: undefined; onSave: () => void | Promise<boolean | void> });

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

export interface SaveBarEntry {
	id: string;
	order: number;
	surface: Element | null;
	element: Element | null;
	save: () => void;
}

export function pickActiveSaveBar(
	entries: readonly SaveBarEntry[],
	activeElement: Element | null,
	openModals: readonly Element[],
): SaveBarEntry | null {
	if (entries.length === 0) return null;

	const topModal = openModals.length > 0 ? openModals[openModals.length - 1] ?? null : null;
	const eligible =
		topModal === null
			? entries
			: entries.filter((entry) => entry.element !== null && topModal.contains(entry.element));

	if (eligible.length === 0) return null;

	if (activeElement !== null) {
		const focused = eligible.filter(
			(entry) => entry.surface !== null && entry.surface.contains(activeElement),
		);
		if (focused.length > 0) {
			return focused.reduce((best, current) => (current.order > best.order ? current : best));
		}
	}

	return eligible.reduce((best, current) => (current.order > best.order ? current : best));
}

let nextSaveBarOrder = 1;
const activeSaveBars = new Map<string, SaveBarEntry>();
let shortcutListenerAttached = false;

function handleGlobalSaveShortcut(event: KeyboardEvent) {
	if (!isSaveShortcut(event)) return;
	const openModals = Array.from(
		document.querySelectorAll('[role="dialog"], [role="alertdialog"]'),
	);
	const winner = pickActiveSaveBar(
		Array.from(activeSaveBars.values()),
		document.activeElement,
		openModals,
	);
	if (winner === null) return;
	event.preventDefault();
	winner.save();
}

function registerActiveSaveBar(entry: Omit<SaveBarEntry, "order">) {
	const existing = activeSaveBars.get(entry.id);
	activeSaveBars.set(entry.id, {
		...entry,
		order: existing?.order ?? nextSaveBarOrder++,
	});
	if (!shortcutListenerAttached && typeof window !== "undefined") {
		window.addEventListener("keydown", handleGlobalSaveShortcut);
		shortcutListenerAttached = true;
	}
}

function unregisterActiveSaveBar(id: string) {
	activeSaveBars.delete(id);
	if (activeSaveBars.size === 0 && shortcutListenerAttached && typeof window !== "undefined") {
		window.removeEventListener("keydown", handleGlobalSaveShortcut);
		shortcutListenerAttached = false;
	}
}

export function SaveBar({
	dirtyCount,
	message,
	saveLabel,
	saving = false,
	disabled = false,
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
	const barId = useId();
	const barRef = useRef<HTMLDivElement>(null);
	usePublishBottomChromeHeight("save-bar", barRef, visible);
	const onSaveRef = useRef(onSave);
	onSaveRef.current = onSave;
	const savingRef = useRef(saving);
	savingRef.current = saving;
	const invalidRef = useRef(invalid);
	invalidRef.current = invalid;
	const disabledRef = useRef(disabled);
	disabledRef.current = disabled;

	useUnsavedChanges({
		dirty: visible && name !== undefined,
		name: name ?? "",
		count: dirtyCount,
		save: async () => {
			if (invalidRef.current || disabledRef.current) return false;
			return (await onSaveRef.current()) === true;
		},
		discard: onDiscard,
	});

	useEffect(() => {
		if (!visible || typeof window === "undefined") return;
		const element = barRef.current;
		registerActiveSaveBar({
			id: barId,
			element,
			surface: element?.parentElement ?? element,
			save: () => {
				if (!savingRef.current && !invalidRef.current && !disabledRef.current) {
					void onSaveRef.current();
				}
			},
		});
		return () => unregisterActiveSaveBar(barId);
	}, [barId, visible]);

	if (!visible) return null;

	const invalidText =
		invalid && invalidCount !== undefined && invalidCount > 0
			? t("invalid", { count: invalidCount })
			: null;
	const resolvedMessage =
		message !== undefined
			? invalidText !== null
				? (
						<>
							{message} · {invalidText}
						</>
					)
				: message
			: (invalidText ?? t("unsaved", { count: dirtyCount }));

	return (
		<div
			ref={barRef}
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
					disabled={invalid || disabled}
					onClick={() => void onSave()}
				>
					{saveLabel ?? t("save")}
				</Button>
			</div>
		</div>
	);
}
