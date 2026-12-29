"use client";

import { Button as UiButton } from "@ui-sdk/react/button";
import { LoaderCircle } from "lucide-react";
import type { ButtonHTMLAttributes, MouseEvent, ReactElement, ReactNode, Ref } from "react";
import { TOUCH_HIT_BORDERED_CLASS } from "../lib/touch.ts";
import { cn } from "../lib/utils.ts";

export type ControlSize = "sm" | "md" | "lg";
export type ButtonVariant = "primary" | "secondary" | "ghost" | "accent" | "danger";

export interface ButtonProps extends Omit<ButtonHTMLAttributes<HTMLButtonElement>, "color"> {
	variant?: ButtonVariant;
	size?: ControlSize;
	filled?: boolean;
	loading?: boolean;
	leadingIcon?: ReactNode;
	trailingIcon?: ReactNode;
	fullWidth?: boolean;
	render?: ReactElement;
	ref?: Ref<HTMLButtonElement>;
}

const VARIANT_CLASS: Record<ButtonVariant, string> = {
	primary: "border-primary bg-primary text-primary-foreground hover:brightness-94",
	secondary: "border-line2 bg-card text-ink hover:brightness-94",
	ghost: "border-transparent bg-transparent text-ink-soft hover:bg-hover",
	accent: "border-accent-soft bg-accent-soft text-accent-ink hover:brightness-94",
	danger: "border-line2 bg-card text-destructive hover:brightness-94",
};

const DANGER_FILLED_CLASS =
	"border-destructive-soft bg-destructive-soft text-destructive hover:brightness-94";

const SIZE_CLASS: Record<ControlSize, string> = {
	sm: "h-7 px-2.5 text-sm touch:h-9",
	md: "h-8 px-3 text-sm touch:h-9",
	lg: "h-10 px-4 text-base",
};

const ICON_SLOT_CLASS: Record<ControlSize, string> = {
	sm: "[&>svg]:size-4",
	md: "[&>svg]:size-4",
	lg: "[&>svg]:size-4.5",
};

export function Button({
	variant = "secondary",
	size = "md",
	filled = false,
	loading = false,
	leadingIcon,
	trailingIcon,
	fullWidth = false,
	render,
	type = "button",
	disabled,
	onClick,
	className,
	children,
	ref,
	...rest
}: ButtonProps) {
	const handleClick = (event: MouseEvent<HTMLElement>) => {
		if (loading) {
			event.preventDefault();
			event.stopPropagation();
			return;
		}
		onClick?.(event as MouseEvent<HTMLButtonElement>);
	};

	const spinnerSize = size === "lg" ? "size-4.5" : "size-4";
	const replaceLeading = loading && leadingIcon !== undefined;
	const overlaySpinner = loading && leadingIcon === undefined;
	const leading = replaceLeading ? (
		<span aria-hidden="true" className="inline-flex shrink-0 items-center justify-center">
			<LoaderCircle className={cn(spinnerSize, "animate-spin")} />
		</span>
	) : leadingIcon ? (
		<span aria-hidden="true" className={cn("inline-flex shrink-0 items-center", ICON_SLOT_CLASS[size])}>
			{leadingIcon}
		</span>
	) : null;

	return (
		<UiButton
			{...rest}
			ref={ref}
			render={render}
			type={render ? undefined : type}
			disabled={disabled}
			aria-busy={loading || undefined}
			aria-disabled={loading || undefined}
			onClick={handleClick}
			className={cn(
				"relative inline-flex shrink-0 items-center justify-center gap-1.5 rounded-md border font-medium whitespace-nowrap select-none transition-colors duration-120",
				TOUCH_HIT_BORDERED_CLASS,
				"disabled:pointer-events-none disabled:opacity-45 data-disabled:pointer-events-none data-disabled:opacity-45",
				loading && "cursor-wait",
				variant === "danger" && filled ? DANGER_FILLED_CLASS : VARIANT_CLASS[variant],
				SIZE_CLASS[size],
				fullWidth && "w-full",
				className,
			)}
		>
			{overlaySpinner ? (
				<span
					aria-hidden="true"
					className="pointer-events-none absolute inset-0 flex items-center justify-center"
				>
					<LoaderCircle className={cn(spinnerSize, "animate-spin")} />
				</span>
			) : null}
			{leading}
			{overlaySpinner ? <span className="invisible">{children}</span> : children}
			{trailingIcon ? (
				<span
					aria-hidden="true"
					className={cn(
						"inline-flex shrink-0 items-center",
						ICON_SLOT_CLASS[size],
						overlaySpinner && "invisible",
					)}
				>
					{trailingIcon}
				</span>
			) : null}
		</UiButton>
	);
}
