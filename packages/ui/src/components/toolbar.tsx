"use client";

import {
	Toolbar as UiToolbar,
	ToolbarButton,
	ToolbarSeparator,
} from "@ui-sdk/react/toolbar";
import { X } from "lucide-react";
import { useEffect, type HTMLAttributes, type ReactNode } from "react";
import { getBottomChromeOffsetCss } from "../lib/bottom-chrome.ts";
import { useMessages } from "../lib/i18n.tsx";
import { cn } from "../lib/utils.ts";

export const toolbarMessages = {
	selectedCount: "{count} selected",
	clearSelection: "Clear selection",
};

export type ToolbarMessages = typeof toolbarMessages;

export interface ToolbarProps extends HTMLAttributes<HTMLDivElement> {
	label: string;
	leading: ReactNode;
	trailing?: ReactNode;
}

export function Toolbar({ label, leading, trailing, className, ...rest }: ToolbarProps) {
	return (
		<UiToolbar
			{...rest}
			aria-label={label}
			className={cn(
				"flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-border px-6 py-2.5",
				className,
			)}
		>
			<div className="flex min-w-0 flex-wrap items-center gap-2">{leading}</div>
			{trailing != null ? (
				<div className="flex shrink-0 items-center gap-2 text-xs text-muted-foreground">
					{trailing}
				</div>
			) : null}
		</UiToolbar>
	);
}

export function ToolbarDivider({ className }: { className?: string }) {
	return (
		<ToolbarSeparator
			className={cn("h-5 w-px shrink-0 bg-border", className)}
		/>
	);
}

export interface SelectionBarAction {
	id: string;
	label: string;
	icon: ReactNode;
	destructive?: boolean;
	run: () => void;
}

export interface SelectionBarProps extends HTMLAttributes<HTMLDivElement> {
	count: number;
	label: string;
	actions: readonly SelectionBarAction[];
	onClear: () => void;
	labels?: Partial<ToolbarMessages>;
}

export function SelectionBar({
	count,
	label,
	actions,
	onClear,
	labels,
	className,
	...rest
}: SelectionBarProps) {
	const t = useMessages("toolbar", toolbarMessages, labels);

	useEffect(() => {
		if (count <= 0) return;
		const onKeyDown = (event: KeyboardEvent) => {
			if (event.key !== "Escape" || event.defaultPrevented) return;
			if (
				document.querySelector(
					'[role="dialog"], [role="alertdialog"], [role="menu"], [role="listbox"], [data-slot="popover-content"]',
				) !== null
			) {
				return;
			}
			onClear();
		};
		window.addEventListener("keydown", onKeyDown);
		return () => window.removeEventListener("keydown", onKeyDown);
	}, [count, onClear]);

	if (count <= 0) return null;

	return (
		<div
			style={{ bottom: getBottomChromeOffsetCss(20) }}
			className={cn(
				"pointer-events-none fixed inset-x-0 z-60 flex justify-center px-4",
				className,
			)}
		>
			<UiToolbar
				{...rest}
				aria-label={label}
				className="pointer-events-auto flex h-12 max-w-full items-center gap-2 overflow-x-auto rounded-xl bg-primary ps-4 pe-2 text-primary-foreground shadow-floating"
			>
				<span
					aria-live="polite"
					className="shrink-0 text-sm font-medium whitespace-nowrap tabular-nums"
				>
					{t("selectedCount", { count })}
				</span>
				<ToolbarSeparator className="mx-1 h-5 w-px shrink-0 bg-line2 opacity-45" />
				<div className="flex shrink-0 items-center gap-1 touch:gap-2">
					{actions.map((action) => (
						<ToolbarButton
							key={action.id}
							type="button"
							onClick={action.run}
							className={cn(
								"inline-flex h-8 shrink-0 items-center gap-1.5 rounded-md px-2.5 text-sm font-medium whitespace-nowrap text-primary-foreground transition-opacity duration-120 hover:opacity-85 touch:h-11",
								"focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring",
							)}
						>
							<span aria-hidden="true" className="inline-flex shrink-0 [&>svg]:size-4">
								{action.icon}
							</span>
							<span>{action.label}</span>
						</ToolbarButton>
					))}
				</div>
				<ToolbarButton
					type="button"
					aria-label={t("clearSelection")}
					onClick={onClear}
					className="inline-flex size-8 shrink-0 items-center justify-center rounded-md text-primary-foreground transition-opacity duration-120 hover:opacity-85 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring touch:size-11"
				>
					<X aria-hidden="true" className="size-4" />
				</ToolbarButton>
			</UiToolbar>
		</div>
	);
}
