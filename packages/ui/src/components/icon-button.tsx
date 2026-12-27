"use client";

import { Button as UiButton } from "@ui-sdk/react/button";
import { Tooltip, TooltipContent, TooltipTrigger } from "@ui-sdk/react/tooltip";
import { LoaderCircle } from "lucide-react";
import type { MouseEvent, ReactNode } from "react";
import { cn } from "../lib/utils.ts";
import type { ButtonProps, ControlSize } from "./button.tsx";

export interface IconButtonProps extends Omit<
	ButtonProps,
	"children" | "leadingIcon" | "trailingIcon" | "filled" | "fullWidth" | "variant"
> {
	label: string;
	icon: ReactNode;
	pressed?: boolean;
}

const SIZE_CLASS: Record<ControlSize, string> = {
	sm: "size-7 [&>svg]:size-4",
	md: "size-8 [&>svg]:size-4",
	lg: "size-10 [&>svg]:size-5",
};

export function IconButton({
	label,
	icon,
	pressed,
	size = "md",
	loading = false,
	disabled,
	type = "button",
	render,
	onClick,
	className,
	ref,
	title: _ignoredTitle,
	...rest
}: IconButtonProps) {
	const handleClick = (event: MouseEvent<HTMLElement>) => {
		if (loading) {
			event.preventDefault();
			event.stopPropagation();
			return;
		}
		onClick?.(event as MouseEvent<HTMLButtonElement>);
	};

	const button = (
		<UiButton
			{...rest}
			ref={ref}
			render={render}
			type={render ? undefined : type}
			disabled={disabled}
			aria-label={label}
			aria-pressed={pressed}
			aria-busy={loading || undefined}
			aria-disabled={loading || undefined}
			onClick={handleClick}
			className={cn(
				"inline-flex shrink-0 items-center justify-center rounded-md border-0 bg-transparent text-muted-foreground transition-colors duration-120 hover:bg-hover hover:text-ink touch:size-11",
				"disabled:pointer-events-none disabled:opacity-45 data-disabled:pointer-events-none data-disabled:opacity-45",
				pressed && "bg-accent-soft text-accent-ink hover:bg-accent-soft hover:text-accent-ink",
				loading && "cursor-wait",
				SIZE_CLASS[size],
				className,
			)}
		>
			{loading ? <LoaderCircle aria-hidden="true" className="animate-spin" /> : icon}
		</UiButton>
	);

	return (
		<Tooltip delay={400}>
			<TooltipTrigger render={button} />
			<TooltipContent
				sideOffset={6}
				className="z-80 rounded-md bg-primary px-2 py-1 text-xs text-primary-foreground shadow-floating"
			>
				{label}
			</TooltipContent>
		</Tooltip>
	);
}
