"use client";

import { Checkbox as UiCheckbox, CheckboxIndicator } from "@ui-sdk/react/checkbox";
import { Check, Minus } from "lucide-react";
import { useId, type Ref } from "react";
import { cn } from "../lib/utils.ts";

export interface CheckboxProps {
	checked: boolean;
	onCheckedChange: (checked: boolean) => void;
	indeterminate?: boolean;
	disabled?: boolean;
	label?: string;
	description?: string;
	id?: string;
	name?: string;
	"aria-label"?: string;
	"aria-describedby"?: string;
	className?: string;
	ref?: Ref<HTMLButtonElement>;
}

export function Checkbox({
	checked,
	onCheckedChange,
	indeterminate = false,
	disabled = false,
	label,
	description,
	id,
	name,
	"aria-label": ariaLabel,
	"aria-describedby": ariaDescribedBy,
	className,
	ref,
}: CheckboxProps) {
	const autoId = useId();
	const controlId = id ?? autoId;
	const descriptionId = description ? `${controlId}-description` : undefined;
	const labelId = description && label && !ariaLabel ? `${controlId}-label` : undefined;
	const describedBy = [ariaDescribedBy, descriptionId].filter(Boolean).join(" ") || undefined;

	const box = (
		<UiCheckbox
			ref={ref}
			id={controlId}
			{...(name === undefined ? {} : { name })}
			checked={indeterminate ? "indeterminate" : checked}
			disabled={disabled}
			aria-label={ariaLabel}
			aria-labelledby={labelId}
			aria-describedby={describedBy}
			onCheckedChange={(next) => onCheckedChange(next === true)}
			className={cn(
				"relative inline-flex size-4 shrink-0 items-center justify-center rounded-sm border border-input bg-card text-background transition-colors duration-120",
				"data-checked:border-accent-ink data-checked:bg-accent-ink data-indeterminate:border-accent-ink data-indeterminate:bg-accent-ink",
				"data-disabled:pointer-events-none",
				!label && !description && "data-disabled:opacity-45",
				"focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring",
				"after:hidden after:content-[''] touch:after:absolute touch:after:-inset-3.5 touch:after:block",
				!label && !description && className,
			)}
		>
			<CheckboxIndicator className="inline-flex items-center justify-center">
				{indeterminate ? (
					<Minus aria-hidden="true" strokeWidth={2.5} className="size-3" />
				) : (
					<Check aria-hidden="true" strokeWidth={2.5} className="size-3" />
				)}
			</CheckboxIndicator>
		</UiCheckbox>
	);

	if (!label && !description) return box;

	return (
		<label
			htmlFor={controlId}
			className={cn(
				"inline-flex gap-2 select-none touch:min-h-11",
				description ? "items-start" : "items-center",
				disabled ? "cursor-not-allowed opacity-45" : "cursor-pointer",
				className,
			)}
		>
			<span className={cn("inline-flex", description && "mt-0.5")}>{box}</span>
			<span className="flex min-w-0 flex-col gap-0.5">
				{label ? (
					<span id={labelId} className="text-base text-ink">
						{label}
					</span>
				) : null}
				{description ? (
					<span id={descriptionId} className="text-xs text-muted-foreground">
						{description}
					</span>
				) : null}
			</span>
		</label>
	);
}
