"use client";

import { Radio, RadioGroup } from "@ui-sdk/react/radio";
import type { ComponentProps, ReactNode } from "react";
import { cn } from "../../lib/utils.ts";

export type SegmentedControlProps<Value extends string = string> = Pick<
	ComponentProps<typeof RadioGroup<Value>>,
	"disabled" | "name" | "id" | "aria-label" | "aria-labelledby" | "aria-describedby"
> & {
	value: Value;
	onValueChange: (value: Value) => void;
	options: readonly { value: Value; label: ReactNode; disabled?: boolean }[];
	size?: "sm" | "md";
	className?: string;
};

export function SegmentedControl<Value extends string>({
	value,
	onValueChange,
	options,
	size = "md",
	className,
	...props
}: SegmentedControlProps<Value>) {
	return (
		<RadioGroup<Value>
			{...props}
			value={value}
			onValueChange={(next) => {
				if (next !== null) onValueChange(next);
			}}
			className={cn(
				"inline-flex max-w-full flex-wrap gap-0.5 rounded-lg border border-border bg-sidebar p-0.5",
				className,
			)}
		>
			{options.map((option) => (
				<Radio
					key={option.value}
					value={option.value}
					{...(option.disabled === undefined ? {} : { disabled: option.disabled })}
					className={cn(
						"rounded-md px-3 text-[13px] text-muted-foreground hover:text-ink data-checked:bg-line2 data-checked:text-ink data-disabled:opacity-50",
						size === "sm" ? "min-h-6" : "min-h-7",
					)}
				>
					{option.label}
				</Radio>
			))}
		</RadioGroup>
	);
}
