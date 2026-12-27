"use client";

import { Textarea as UiTextarea } from "@ui-sdk/react/textarea";
import type { Ref, TextareaHTMLAttributes } from "react";
import { cn } from "../lib/utils.ts";

export interface TextareaProps extends Omit<
	TextareaHTMLAttributes<HTMLTextAreaElement>,
	"value" | "defaultValue" | "onChange" | "onSubmit"
> {
	value?: string;
	defaultValue?: string;
	onValueChange?: (value: string) => void;
	invalid?: boolean;
	autoGrow?: { maxRows: number };
	mono?: boolean;
	ref?: Ref<HTMLTextAreaElement>;
}

export function Textarea({
	value,
	defaultValue,
	onValueChange,
	invalid = false,
	autoGrow,
	mono = false,
	rows = 3,
	style,
	className,
	ref,
	...rest
}: TextareaProps) {
	const longPrompt = rows >= 11;
	const verticalPaddingRem = longPrompt ? 2 : 1.5;
	const lineHeightRem = longPrompt ? 1.5 : 1.375;

	return (
		<UiTextarea
			{...rest}
			ref={ref}
			rows={rows}
			{...(value === undefined ? {} : { value })}
			{...(defaultValue === undefined ? {} : { defaultValue })}
			{...(autoGrow ? { autoResize: true } : {})}
			aria-invalid={invalid || rest["aria-invalid"] || undefined}
			onValueChange={(next) => onValueChange?.(next)}
			style={
				autoGrow
					? {
							maxHeight: `calc(${autoGrow.maxRows} * ${lineHeightRem}rem + ${verticalPaddingRem}rem)`,
							...style,
						}
					: style
			}
			className={cn(
				"w-full rounded-md border bg-card text-base text-ink transition-colors duration-120 placeholder:text-muted-foreground touch:text-lg",
				"focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring",
				"disabled:pointer-events-none disabled:opacity-45 data-disabled:pointer-events-none data-disabled:opacity-45",
				"read-only:bg-sunk",
				invalid ? "border-destructive" : "border-input",
				longPrompt ? "p-4 leading-6" : "p-3",
				autoGrow ? "resize-none overflow-y-auto" : "resize-y",
				mono && "font-mono",
				className,
			)}
		/>
	);
}
