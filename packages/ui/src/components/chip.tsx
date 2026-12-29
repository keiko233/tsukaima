"use client";

import { Button as UiButton } from "@ui-sdk/react/button";
import { X } from "lucide-react";
import type { ButtonHTMLAttributes, KeyboardEvent, ReactNode } from "react";
import { useMessages } from "../lib/i18n.tsx";
import { TOUCH_HIT_BORDERED_CLASS, TOUCH_HIT_SQUARE_CLASS } from "../lib/touch.ts";
import { cn } from "../lib/utils.ts";

export const chipMessages = {
	remove: "Remove “{name}”",
	removeFallback: "Remove",
};

export type ChipMessages = typeof chipMessages;

export interface ChipProps extends Omit<ButtonHTMLAttributes<HTMLButtonElement>, "onClick"> {
	selected?: boolean;
	onSelectedChange?: (selected: boolean) => void;
	count?: number;
	icon?: ReactNode;
	onRemove?: () => void;
	removeLabel?: string;
	disabled?: boolean;
	labels?: Partial<ChipMessages>;
	children: ReactNode;
}

export function Chip({
	selected = false,
	onSelectedChange,
	count,
	icon,
	onRemove,
	removeLabel,
	disabled = false,
	labels,
	className,
	children,
	...rest
}: ChipProps) {
	const t = useMessages("chip", chipMessages, labels);

	const sharedClass = cn(
		"relative inline-flex h-7 shrink-0 items-center gap-1.5 rounded-full border px-2.5 text-sm whitespace-nowrap transition-colors duration-120 touch:h-9 touch:min-w-11 touch:justify-center touch:px-3",
		selected
			? "border-accent-line bg-accent-soft font-medium text-accent-ink"
			: "border-line2 bg-card text-ink-soft",
		disabled && "pointer-events-none opacity-45",
		className,
	);

	const content = (
		<>
			{icon ? (
				<span aria-hidden="true" className="inline-flex shrink-0 items-center [&>svg]:size-3.5">
					{icon}
				</span>
			) : null}
			<span>{children}</span>
			{count !== undefined ? (
				<span className="text-xs font-normal text-muted-foreground tabular-nums">{count}</span>
			) : null}
		</>
	);

	if (onRemove) {
		const resolvedRemoveLabel =
			removeLabel ??
			(typeof children === "string" ? t("remove", { name: children }) : t("removeFallback"));

		const removeAndMoveFocus = (current: HTMLElement) => {
			const group = current.parentElement;
			const chips = group
				? Array.from(group.querySelectorAll<HTMLElement>("[data-chip-removable]"))
				: [];
			const index = chips.indexOf(current);
			const nextTarget =
				(index >= 0 ? chips[index + 1] : undefined) ??
				(index > 0 ? chips[index - 1] : undefined) ??
				group;
			onRemove();
			queueMicrotask(() => {
				if (nextTarget && nextTarget.isConnected) {
					if (!nextTarget.hasAttribute("tabindex") && nextTarget === group) {
						nextTarget.tabIndex = -1;
					}
					nextTarget.focus();
				}
			});
		};

		const handleKeyDown = (event: KeyboardEvent<HTMLSpanElement>) => {
			if (disabled) return;
			if (event.key === "Backspace" || event.key === "Delete") {
				event.preventDefault();
				removeAndMoveFocus(event.currentTarget);
			}
		};

		return (
			<span
				data-chip-removable=""
				tabIndex={disabled ? -1 : 0}
				aria-disabled={disabled || undefined}
				onKeyDown={handleKeyDown}
				className={cn(
					sharedClass,
					"pe-1.5 touch:pe-0 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring",
				)}
			>
				{content}
				<UiButton
					type="button"
					disabled={disabled}
					aria-label={resolvedRemoveLabel}
					onClick={(event) => {
						event.stopPropagation();
						const chip = event.currentTarget.closest<HTMLElement>("[data-chip-removable]");
						if (chip) removeAndMoveFocus(chip);
						else onRemove();
					}}
					className={cn(
						"relative inline-flex size-4 shrink-0 items-center justify-center rounded-full text-muted-foreground transition-colors duration-120 hover:bg-hover hover:text-ink touch:size-9",
						TOUCH_HIT_SQUARE_CLASS,
					)}
				>
					<X aria-hidden="true" className="size-3" />
				</UiButton>
			</span>
		);
	}

	return (
		<UiButton
			{...rest}
			type="button"
			disabled={disabled}
			aria-pressed={selected}
			onClick={() => onSelectedChange?.(!selected)}
			className={cn(
				sharedClass,
				// Only here: on a removable chip this overlay would sit on top of the remove button.
				TOUCH_HIT_BORDERED_CLASS,
				!selected && "hover:bg-hover",
				"focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring",
			)}
		>
			{content}
		</UiButton>
	);
}
