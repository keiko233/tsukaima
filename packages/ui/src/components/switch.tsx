"use client";

import { Switch as UiSwitch, SwitchThumb } from "@ui-sdk/react/switch";
import { useId, type Ref } from "react";
import { cn } from "../lib/utils.ts";

export interface SwitchProps {
	checked: boolean;
	onCheckedChange: (checked: boolean) => void;
	disabled?: boolean;
	loading?: boolean;
	label?: string;
	id?: string;
	name?: string;
	"aria-label"?: string;
	"aria-describedby"?: string;
	className?: string;
	ref?: Ref<HTMLButtonElement>;
}

export function Switch({
	checked,
	onCheckedChange,
	disabled = false,
	loading = false,
	label,
	id,
	name,
	"aria-label": ariaLabel,
	"aria-describedby": ariaDescribedBy,
	className,
	ref,
}: SwitchProps) {
	const generatedId = useId();
	const controlId = id ?? generatedId;

	const control = (
		<UiSwitch
			ref={ref}
			id={controlId}
			{...(name === undefined ? {} : { name })}
			checked={checked}
			disabled={disabled || loading}
			aria-busy={loading || undefined}
			aria-label={ariaLabel}
			aria-describedby={ariaDescribedBy}
			onCheckedChange={(next) => {
				if (!loading) onCheckedChange(next);
			}}
			className={cn(
				"relative inline-flex h-5 w-9 shrink-0 items-center rounded-full bg-input p-0.5 transition-colors duration-120",
				"data-checked:bg-accent-ink data-disabled:pointer-events-none",
				!label && "data-disabled:opacity-45",
				"focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring",
				"after:hidden after:content-[''] touch:after:absolute touch:after:-inset-x-1 touch:after:-inset-y-3 touch:after:block",
				loading && "cursor-wait",
				!label && className,
			)}
		>
			<SwitchThumb className="size-4 rounded-full bg-background transition-transform duration-120 data-checked:translate-x-4 rtl:data-checked:-translate-x-4" />
		</UiSwitch>
	);

	if (!label) return control;

	return (
		<label
			htmlFor={controlId}
			className={cn(
				"inline-flex items-center gap-2 text-base text-ink touch:min-h-11",
				disabled && "opacity-45",
				className,
			)}
		>
			{control}
			<span>{label}</span>
		</label>
	);
}
