"use client";

import { useRef, useState } from "react";

/**
 * Numeric setting input that keeps the typed text while it is being edited.
 * Clearing the box emits `NaN` so the owning form can block saving instead of
 * silently storing a coerced `0`, and the prop only retakes control when the
 * caller hands back a value this field did not emit (save, discard, refetch).
 */
export function NumberField({
	className,
	describedBy,
	id,
	invalid,
	max,
	min,
	onChange,
	step = 1,
	value,
}: {
	readonly className?: string;
	readonly describedBy?: string;
	readonly id?: string;
	readonly invalid: boolean;
	readonly max: number;
	readonly min: number;
	readonly onChange: (value: number) => void;
	readonly step?: number;
	readonly value: number;
}) {
	const [text, setText] = useState(() => (Number.isFinite(value) ? String(value) : ""));
	const emitted = useRef(value);
	if (!Object.is(value, emitted.current)) {
		emitted.current = value;
		setText(Number.isFinite(value) ? String(value) : "");
	}

	return (
		<input
			{...(describedBy === undefined ? {} : { "aria-describedby": describedBy })}
			aria-invalid={invalid}
			className={className}
			id={id}
			max={max}
			min={min}
			step={step}
			type="number"
			value={text}
			onChange={(event) => {
				const next = event.target.value;
				setText(next);
				const parsed = next.trim().length === 0 ? Number.NaN : Number(next);
				emitted.current = parsed;
				onChange(parsed);
			}}
		/>
	);
}
