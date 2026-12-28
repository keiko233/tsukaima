"use client";

import { Radio, RadioGroup as UiRadioGroup, RadioIndicator } from "@ui-sdk/react/radio";
import type { ReactNode } from "react";
import { cn } from "../lib/utils.ts";

export interface RadioGroupOption<V extends string = string> {
	value: V;
	label: ReactNode;
	description?: ReactNode;
	disabled?: boolean;
}

export interface RadioGroupProps<V extends string = string> {
	value: V;
	onValueChange: (value: V) => void;
	options: readonly RadioGroupOption<V>[];
	name?: string;
	disabled?: boolean;
	"aria-label"?: string;
	"aria-labelledby"?: string;
	"aria-describedby"?: string;
	className?: string;
}

export function RadioGroup<V extends string = string>({
	value,
	onValueChange,
	options,
	name,
	disabled = false,
	"aria-label": ariaLabel,
	"aria-labelledby": ariaLabelledBy,
	"aria-describedby": ariaDescribedBy,
	className,
}: RadioGroupProps<V>) {
	return (
		<UiRadioGroup<V>
			value={value}
			{...(name === undefined ? {} : { name })}
			disabled={disabled}
			aria-label={ariaLabel}
			aria-labelledby={ariaLabelledBy}
			aria-describedby={ariaDescribedBy}
			onValueChange={(next) => {
				if (next !== null) onValueChange(next);
			}}
			className={cn("flex flex-col gap-2", className)}
		>
			{options.map((option) => (
				<label
					key={option.value}
					className={cn(
						"flex min-h-8 cursor-pointer items-start gap-2.5 select-none touch:min-h-11",
						(disabled || option.disabled) && "cursor-not-allowed opacity-45",
					)}
				>
					<Radio
						value={option.value}
						{...(option.disabled === undefined ? {} : { disabled: option.disabled })}
						className={cn(
							"mt-0.5 inline-flex size-4 shrink-0 items-center justify-center rounded-full border border-input bg-card transition-colors duration-120",
							"data-checked:border-accent-ink",
							"focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring",
						)}
					>
						<RadioIndicator className="size-full rounded-full border-4 border-accent-ink bg-card" />
					</Radio>
					<span className="flex min-w-0 flex-col gap-0.5">
						<span className="text-base text-ink">{option.label}</span>
						{option.description !== undefined && option.description !== null ? (
							<span className="text-xs text-muted-foreground">{option.description}</span>
						) : null}
					</span>
				</label>
			))}
		</UiRadioGroup>
	);
}
