"use client";

import {
	Popover as UiPopover,
	PopoverClose as UiPopoverClose,
	PopoverContent as UiPopoverContent,
	PopoverDescription as UiPopoverDescription,
	PopoverTitle as UiPopoverTitle,
	PopoverTrigger as UiPopoverTrigger,
} from "@ui-sdk/react/popover";
import type { ComponentProps, ReactNode } from "react";
import { cn } from "../lib/utils.ts";

export {
	UiPopover as Popover,
	UiPopoverTrigger as PopoverTrigger,
	UiPopoverClose as PopoverClose,
};

export interface PopoverContentProps extends Omit<
	ComponentProps<typeof UiPopoverContent>,
	"className" | "side" | "align"
> {
	side?: "top" | "right" | "bottom" | "left";
	align?: "start" | "center" | "end";
	className?: string;
	children: ReactNode;
}

export function PopoverContent({
	side = "bottom",
	align = "center",
	sideOffset = 6,
	className,
	children,
	...props
}: PopoverContentProps) {
	return (
		<UiPopoverContent
			{...props}
			side={side}
			align={align}
			sideOffset={sideOffset}
			className={cn(
				"z-60 max-h-[calc(100dvh-2rem)] max-w-[calc(100vw-2rem)] overflow-auto rounded-xl border border-border bg-card p-3 text-ink shadow-floating outline-none",
				"transition-opacity duration-160 ease-out data-starting-style:opacity-0 data-ending-style:opacity-0",
				className,
			)}
		>
			{children}
		</UiPopoverContent>
	);
}

export function PopoverTitle({
	className,
	...props
}: ComponentProps<typeof UiPopoverTitle> & { className?: string }) {
	return <UiPopoverTitle {...props} className={cn("wrap-anywhere text-base font-semibold text-ink", className)} />;
}

export function PopoverDescription({
	className,
	...props
}: ComponentProps<typeof UiPopoverDescription> & { className?: string }) {
	return (
		<UiPopoverDescription
			{...props}
			className={cn("mt-1 wrap-anywhere text-sm text-muted-foreground", className)}
		/>
	);
}
