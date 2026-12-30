"use client";

import { Input as UiInput, InputGroup } from "@ui-sdk/react/input";
import { useRef, useState, type KeyboardEvent, type Ref } from "react";
import { cn } from "../lib/utils.ts";
import type { ControlSize } from "./button.tsx";

export interface NumberInputProps {
	value: number;
	onValueChange: (value: number) => void;
	unit: string;
	min?: number;
	max?: number;
	step?: number;
	placeholder?: string;
	invalid?: boolean;
	size?: ControlSize;
	disabled?: boolean;
	id?: string;
	"aria-label"?: string;
	"aria-describedby"?: string;
	className?: string;
	ref?: Ref<HTMLInputElement>;
}

const BOX_SIZE_CLASS: Record<ControlSize, string> = {
	sm: "h-7",
	md: "h-8",
	lg: "h-10",
};

function decimalPlaces(n: number): number {
	const text = String(n);
	const dot = text.indexOf(".");
	return dot === -1 ? 0 : text.length - dot - 1;
}

function stepValue(current: number, delta: number, step: number, min?: number, max?: number): number {
	const base = Number.isFinite(current) ? current : min ?? 0;
	const factor = 10 ** Math.max(decimalPlaces(base), decimalPlaces(step));
	const stepped = Math.round((base + delta) * factor) / factor;
	if (min !== undefined && stepped < min) return min;
	if (max !== undefined && stepped > max) return max;
	return stepped;
}

export function NumberInput({
	value,
	onValueChange,
	unit,
	min,
	max,
	step = 1,
	placeholder,
	invalid = false,
	size = "md",
	disabled = false,
	id,
	"aria-label": ariaLabel,
	"aria-describedby": ariaDescribedBy,
	className,
	ref,
}: NumberInputProps) {
	const [text, setText] = useState(() => (Number.isFinite(value) ? String(value) : ""));
	const emitted = useRef(value);

	if (!Object.is(value, emitted.current)) {
		emitted.current = value;
		setText(Number.isFinite(value) ? String(value) : "");
	}

	const emit = (nextText: string, nextValue: number) => {
		setText(nextText);
		emitted.current = nextValue;
		onValueChange(nextValue);
	};

	const handleValueChange = (next: string) => {
		const trimmed = next.trim();
		const parsed = trimmed.length === 0 ? Number.NaN : Number(trimmed);
		emit(next, parsed);
	};

	const handleKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
		if (disabled) return;
		if (event.key !== "ArrowUp" && event.key !== "ArrowDown") return;
		event.preventDefault();
		const parsed = text.trim().length === 0 ? Number.NaN : Number(text.trim());
		const next = stepValue(parsed, event.key === "ArrowUp" ? step : -step, step, min, max);
		emit(String(next), next);
	};

	return (
		<InputGroup
			className={cn(
				"inline-flex w-28 min-w-0 shrink-0 items-center gap-2 rounded-md border bg-card px-2.5 transition-colors duration-120 touch:h-10",
				"focus-within:outline-2 focus-within:outline-offset-2 focus-within:outline-ring",
				invalid ? "border-destructive" : "border-input",
				disabled && "pointer-events-none opacity-45",
				BOX_SIZE_CLASS[size],
				className,
			)}
		>
			<UiInput
				ref={ref}
				id={id}
				type="text"
				inputMode="decimal"
				value={text}
				{...(placeholder === undefined ? {} : { placeholder })}
				disabled={disabled}
				aria-label={ariaLabel}
				aria-describedby={ariaDescribedBy}
				aria-invalid={invalid || undefined}
				onValueChange={(next) => handleValueChange(next)}
				onKeyDown={handleKeyDown}
				className={cn(
					"h-full min-w-0 flex-1 bg-transparent text-ink tabular-nums outline-none placeholder:text-muted-foreground focus-visible:outline-none disabled:cursor-not-allowed touch:h-11 touch:text-lg",
					size === "lg" ? "text-base" : "text-sm",
				)}
			/>
			<span className="inline-flex shrink-0 items-center text-xs whitespace-nowrap text-muted-foreground">
				{unit}
			</span>
		</InputGroup>
	);
}
