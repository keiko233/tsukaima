"use client";

import {
	Collapsible,
	CollapsiblePanel,
	CollapsibleTrigger,
} from "@ui-sdk/react/collapsible";
import { ChevronRight } from "lucide-react";
import type { ComponentProps, ReactNode } from "react";
import { cn } from "../lib/utils.ts";

export interface DisclosureProps {
	open?: boolean;
	defaultOpen?: boolean;
	onOpenChange?: (open: boolean) => void;
	disabled?: boolean;
	className?: string;
	children: ReactNode;
}

export function Disclosure({
	open,
	defaultOpen = false,
	onOpenChange,
	disabled,
	className,
	children,
}: DisclosureProps) {
	return (
		<Collapsible
			defaultOpen={defaultOpen}
			{...(open === undefined ? {} : { open })}
			{...(disabled === undefined ? {} : { disabled })}
			{...(onOpenChange === undefined
				? {}
				: { onOpenChange: (next) => onOpenChange(next) })}
			{...(className === undefined ? {} : { className })}
		>
			{children}
		</Collapsible>
	);
}

export interface DisclosureTriggerProps
	extends Omit<ComponentProps<typeof CollapsibleTrigger>, "children" | "className"> {
	children: ReactNode;
	className?: string;
}

export function DisclosureTrigger({
	children,
	className,
	...props
}: DisclosureTriggerProps) {
	return (
		<CollapsibleTrigger
			{...props}
			className={cn(
				"group flex w-full min-w-0 items-center gap-2 rounded-md py-2 text-start text-sm font-medium text-ink transition-colors duration-120 hover:text-ink touch:min-h-11",
				"focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring",
				"disabled:pointer-events-none disabled:opacity-45 data-disabled:pointer-events-none data-disabled:opacity-45",
				className,
			)}
		>
			<ChevronRight
				aria-hidden="true"
				className="size-3.5 shrink-0 text-muted-foreground transition-transform duration-120 group-data-open:rotate-90"
			/>
			<span className="min-w-0 flex-1 wrap-anywhere">{children}</span>
		</CollapsibleTrigger>
	);
}

export interface DisclosurePanelProps
	extends Omit<ComponentProps<typeof CollapsiblePanel>, "className"> {
	className?: string;
}

export function DisclosurePanel({ className, ...props }: DisclosurePanelProps) {
	return <CollapsiblePanel {...props} className={cn("py-2 ps-4", className)} />;
}
