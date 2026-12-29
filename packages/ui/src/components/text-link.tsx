"use client";

import { Button as UiButton } from "@ui-sdk/react/button";
import type { ButtonHTMLAttributes, MouseEvent, ReactElement, ReactNode, Ref } from "react";
import { TOUCH_HIT_CLASS } from "../lib/touch.ts";
import { cn } from "../lib/utils.ts";

export interface TextLinkProps extends ButtonHTMLAttributes<HTMLButtonElement> {
	leadingIcon?: ReactNode;
	render?: ReactElement;
	ref?: Ref<HTMLButtonElement>;
}

export function TextLink({
	leadingIcon,
	render,
	type = "button",
	onClick,
	className,
	children,
	ref,
	...rest
}: TextLinkProps) {
	return (
		<UiButton
			{...rest}
			ref={ref}
			render={render}
			type={render ? undefined : type}
			onClick={
				onClick ? (event) => onClick(event as MouseEvent<HTMLButtonElement>) : undefined
			}
			className={cn(
				"relative inline-flex h-6 shrink-0 items-center gap-1 rounded-sm bg-transparent px-1 text-xs font-medium text-accent-ink underline-offset-3 transition-colors duration-120 hover:underline touch:h-9",
				TOUCH_HIT_CLASS,
				"disabled:pointer-events-none disabled:opacity-45 data-disabled:pointer-events-none data-disabled:opacity-45",
				className,
			)}
		>
			{leadingIcon ? (
				<span aria-hidden="true" className="inline-flex shrink-0 items-center [&>svg]:size-3">
					{leadingIcon}
				</span>
			) : null}
			{children}
		</UiButton>
	);
}
