"use client";

import {
	Tooltip as UiTooltip,
	TooltipContent as UiTooltipContent,
	TooltipTrigger as UiTooltipTrigger,
} from "@ui-sdk/react/tooltip";
import type { ReactElement, ReactNode } from "react";
import { useHoverCapable } from "../lib/hooks/use-hover-capable.ts";
import { cn } from "../lib/utils.ts";

export interface TooltipProps {
	content: ReactNode;
	side?: "top" | "right" | "bottom" | "left";
	delay?: number;
	children: ReactElement;
	className?: string;
}

export function Tooltip({
	content,
	side = "top",
	delay = 500,
	children,
	className,
}: TooltipProps) {
	const canHover = useHoverCapable();

	return (
		<UiTooltip
			delay={delay}
			onOpenChange={(next, details) => {
				if (next && details.reason === "trigger-hover" && !canHover) {
					details.cancel();
				}
			}}
		>
			<UiTooltipTrigger render={children} />
			<UiTooltipContent
				side={side}
				sideOffset={6}
				className={cn(
					"z-80 max-w-60 rounded-md bg-primary px-2 py-1 text-xs wrap-anywhere text-primary-foreground shadow-floating touch:hidden",
					"transition-opacity duration-160 ease-out data-starting-style:opacity-0 data-ending-style:opacity-0",
					className,
				)}
			>
				{content}
			</UiTooltipContent>
		</UiTooltip>
	);
}
