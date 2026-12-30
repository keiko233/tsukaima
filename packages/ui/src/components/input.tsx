"use client";

import { Input as UiInput, InputGroup } from "@ui-sdk/react/input";
import { Search } from "lucide-react";
import {
	useState,
	type InputHTMLAttributes,
	type KeyboardEvent,
	type ReactNode,
	type Ref,
} from "react";
import { cn } from "../lib/utils.ts";
import type { ControlSize } from "./button.tsx";

export interface InputProps extends Omit<
	InputHTMLAttributes<HTMLInputElement>,
	"value" | "defaultValue" | "onChange" | "size"
> {
	value?: string;
	defaultValue?: string;
	onValueChange?: (value: string) => void;
	size?: ControlSize;
	invalid?: boolean;
	leadingIcon?: ReactNode;
	suffix?: ReactNode;
	mono?: boolean;
	ref?: Ref<HTMLInputElement>;
}

const BOX_SIZE_CLASS: Record<ControlSize, string> = {
	sm: "h-7",
	md: "h-8",
	lg: "h-10",
};

export function Input({
	value,
	defaultValue,
	onValueChange,
	size = "md",
	invalid = false,
	leadingIcon,
	suffix,
	mono = false,
	type = "text",
	disabled,
	readOnly,
	onKeyDown,
	className,
	ref,
	...rest
}: InputProps) {
	const controlled = value !== undefined;
	const [internalValue, setInternalValue] = useState(defaultValue ?? "");
	const currentValue = controlled ? value : internalValue;
	const resolvedIcon =
		leadingIcon !== undefined ? leadingIcon : type === "search" ? <Search aria-hidden="true" /> : null;

	const handleValueChange = (next: string) => {
		if (!controlled) setInternalValue(next);
		onValueChange?.(next);
	};

	const handleKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
		onKeyDown?.(event);
		if (event.defaultPrevented) return;
		if (type === "search" && event.key === "Escape" && currentValue.length > 0 && !readOnly && !disabled) {
			event.preventDefault();
			event.stopPropagation();
			handleValueChange("");
		}
	};

	return (
		<InputGroup
			className={cn(
				"flex w-full min-w-0 items-center gap-2 rounded-md border px-2.5 transition-colors duration-120 touch:h-10",
				"focus-within:outline-2 focus-within:outline-offset-2 focus-within:outline-ring",
				readOnly ? "bg-sunk" : "bg-card",
				invalid ? "border-destructive" : "border-input",
				disabled && "pointer-events-none opacity-45",
				BOX_SIZE_CLASS[size],
				className,
			)}
		>
			{resolvedIcon ? (
				<span
					aria-hidden="true"
					className="inline-flex shrink-0 items-center text-muted-foreground [&>svg]:size-4"
				>
					{resolvedIcon}
				</span>
			) : null}
			<UiInput
				{...rest}
				ref={ref}
				type={type}
				value={currentValue}
				disabled={disabled}
				readOnly={readOnly}
				aria-invalid={invalid || rest["aria-invalid"] || undefined}
				onValueChange={(next) => handleValueChange(next)}
				onKeyDown={handleKeyDown}
				className={cn(
					"h-full min-w-0 flex-1 bg-transparent text-ink outline-none placeholder:text-muted-foreground focus-visible:outline-none disabled:cursor-not-allowed touch:h-11 touch:text-lg",
					type === "search" && "[&::-webkit-search-cancel-button]:hidden",
					size === "lg" ? "text-base" : "text-sm",
					mono && "font-mono",
				)}
			/>
			{suffix !== undefined && suffix !== null ? (
				<span className="inline-flex shrink-0 items-center text-xs whitespace-nowrap text-muted-foreground">
					{suffix}
				</span>
			) : null}
		</InputGroup>
	);
}
