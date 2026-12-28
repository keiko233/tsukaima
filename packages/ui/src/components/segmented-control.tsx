"use client";

import {
	SegmentedControl as UiSegmentedControl,
	SegmentedControlIndicator,
	SegmentedControlItem,
} from "@ui-sdk/react/segmented-control";
import type { ReactNode } from "react";
import { cn } from "../lib/utils.ts";

export interface SegmentedControlOption<V extends string = string> {
	value: V;
	label: ReactNode;
	disabled?: boolean;
}

export interface SegmentedControlProps<V extends string = string> {
	value: V;
	onValueChange: (value: V) => void;
	options: readonly SegmentedControlOption<V>[];
	size?: "sm" | "md";
	fullWidth?: boolean;
	disabled?: boolean;
	name?: string;
	id?: string;
	"aria-label"?: string;
	"aria-labelledby"?: string;
	"aria-describedby"?: string;
	className?: string;
}

export function SegmentedControl<V extends string = string>({
	value,
	onValueChange,
	options,
	size = "md",
	fullWidth = false,
	disabled = false,
	name,
	id,
	"aria-label": ariaLabel,
	"aria-labelledby": ariaLabelledBy,
	"aria-describedby": ariaDescribedBy,
	className,
}: SegmentedControlProps<V>) {
	return (
		<UiSegmentedControl<V>
			value={value}
			disabled={disabled}
			{...(name === undefined ? {} : { name })}
			{...(id === undefined ? {} : { id })}
			aria-label={ariaLabel}
			aria-labelledby={ariaLabelledBy}
			aria-describedby={ariaDescribedBy}
			onValueChange={(next) => {
				if (next !== null) onValueChange(next);
			}}
			className={cn(
				"relative isolate inline-flex flex-nowrap items-center gap-0.5 rounded-lg bg-sunk p-0.5 touch:h-11",
				size === "sm" ? "h-7" : "h-8",
				fullWidth && "w-full",
				disabled && "opacity-45",
				className,
			)}
		>
			<SegmentedControlIndicator className="pointer-events-none absolute top-(--segmented-control-indicator-top) left-(--segmented-control-indicator-left) -z-10 h-(--segmented-control-indicator-height) w-(--segmented-control-indicator-width) rounded-md bg-card shadow-raised transition-[top,left,width,height] duration-120 ease-out not-data-visible:hidden data-[activation-direction=none]:transition-none" />
			{options.map((option) => (
				<SegmentedControlItem
					key={option.value}
					value={option.value}
					{...(option.disabled === undefined ? {} : { disabled: option.disabled })}
					className={cn(
						"relative inline-flex shrink-0 items-center justify-center rounded-md font-medium whitespace-nowrap text-muted-foreground transition-colors duration-120 hover:text-ink touch:h-10 touch:min-w-11",
						"after:hidden after:content-[''] touch:after:absolute touch:after:inset-x-0 touch:after:-inset-y-0.5 touch:after:block",
						"data-checked:text-ink data-disabled:pointer-events-none",
						!disabled && "data-disabled:opacity-45",
						"focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring",
						size === "sm" ? "h-6 px-2.5 text-xs" : "h-7 px-3 text-sm",
						fullWidth && "flex-1",
					)}
				>
					{option.label}
				</SegmentedControlItem>
			))}
		</UiSegmentedControl>
	);
}
