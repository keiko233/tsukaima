"use client";

import { Button as UiButton } from "@ui-sdk/react/button";
import { LoaderCircle } from "lucide-react";
import type { MouseEvent, ReactNode } from "react";
import { TOUCH_HIT_SQUARE_CLASS } from "../lib/touch.ts";
import { cn } from "../lib/utils.ts";
import type { ButtonProps, ControlSize } from "./button.tsx";
import { Tooltip } from "./tooltip.tsx";

export interface IconButtonProps extends Omit<
	ButtonProps,
	"children" | "leadingIcon" | "trailingIcon" | "filled" | "fullWidth" | "variant"
> {
	label: string;
	icon: ReactNode;
	pressed?: boolean;
	destructive?: boolean;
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
	destructive = false,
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
		if (loading || disabled) {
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
			aria-label={label}
			aria-pressed={pressed}
			aria-busy={loading || undefined}
			aria-disabled={disabled || loading || undefined}
			onClick={handleClick}
			className={cn(
				"relative inline-flex shrink-0 items-center justify-center rounded-md border-0 bg-transparent text-muted-foreground transition-colors duration-120 hover:bg-hover hover:text-ink touch:size-9",
				TOUCH_HIT_SQUARE_CLASS,
				destructive && "text-destructive hover:bg-destructive-soft hover:text-destructive",
				disabled &&
					(destructive
						? "cursor-not-allowed opacity-45 hover:bg-transparent hover:text-destructive"
						: "cursor-not-allowed opacity-45 hover:bg-transparent hover:text-muted-foreground"),
				pressed && "bg-accent-soft text-accent-ink hover:bg-accent-soft hover:text-accent-ink",
				loading && "cursor-wait",
				SIZE_CLASS[size],
				className,
			)}
		>
			{loading ? <LoaderCircle aria-hidden="true" className="animate-spin" /> : icon}
		</UiButton>
	);

	return <Tooltip content={label}>{button}</Tooltip>;
}
