"use client";

import {
	EditorialSelect,
	EditorialSelectContent,
	EditorialSelectTrigger,
	EditorialSelectValue,
	EditorialSwitch,
	PreferenceRow,
} from "@tsukaima/ui";
import { useId, useRef, useState, type ReactNode } from "react";
import {
	formatListDraft,
	isPolicyNumberValid,
	parseOptionalNumber,
	parseRequiredNumber,
} from "./policy-draft";

export const fieldClass =
	"h-8 w-full rounded-md border border-line2 bg-card px-2.5 text-[13px] text-ink outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50 aria-[invalid=true]:border-destructive";
export const textareaClass =
	"min-h-16 w-full resize-y rounded-md border border-line2 bg-card px-2.5 py-1.5 text-[13px] text-ink outline-none focus-visible:ring-2 focus-visible:ring-ring disabled:opacity-50";

export function Field({
	children,
	hint,
	label,
}: {
	children: ReactNode;
	hint?: string;
	label: string;
}) {
	return (
		<label className="preference-row flex min-w-0 flex-col gap-1.5 border-b border-border py-3 text-[13px] text-ink last:border-b-0">
			<span>{label}</span>
			{children}
			{hint ? <span className="text-xs text-muted-foreground">{hint}</span> : null}
		</label>
	);
}

export function Toggle({
	checked,
	label,
	onChange,
}: {
	checked: boolean;
	label: string;
	onChange: (value: boolean) => void;
}) {
	const id = useId();
	return (
		<PreferenceRow label={label} htmlFor={id} className="text-[13px]">
			<EditorialSwitch id={id} aria-label={label} checked={checked} onCheckedChange={onChange} />
		</PreferenceRow>
	);
}

export function PolicySelectField<Value extends string>({
	children,
	hint,
	label,
	value,
	onValueChange,
}: {
	children: ReactNode;
	hint?: string;
	label: string;
	value: Value;
	onValueChange: (value: Value) => void;
}) {
	const id = useId();
	const hintId = hint === undefined ? undefined : `${id}-hint`;
	return (
		<PreferenceRow
			label={label}
			htmlFor={id}
			hint={hint}
			{...(hintId === undefined ? {} : { hintId })}
			className="text-[13px]"
		>
			<EditorialSelect value={value} onValueChange={onValueChange}>
				<EditorialSelectTrigger
					id={id}
					aria-label={label}
					aria-describedby={hintId}
					className="w-full"
				>
					<EditorialSelectValue />
				</EditorialSelectTrigger>
				<EditorialSelectContent>{children}</EditorialSelectContent>
			</EditorialSelect>
		</PreferenceRow>
	);
}

export function PolicyNumberField({
	disabled,
	max,
	min,
	onChange,
	step,
	value,
}: {
	readonly disabled?: boolean;
	readonly max?: number;
	readonly min?: number;
	readonly onChange: (value: number) => void;
	readonly step?: number;
	readonly value: number;
}) {
	const [text, setText] = useState(() => (Number.isFinite(value) ? String(value) : ""));
	const emitted = useRef<number>(value);
	if (!Object.is(value, emitted.current)) {
		emitted.current = value;
		setText(Number.isFinite(value) ? String(value) : "");
	}
	const valid = isPolicyNumberValid(value, {
		...(max === undefined ? {} : { max }),
		...(min === undefined ? {} : { min }),
	});

	return (
		<input
			type="number"
			aria-invalid={!valid}
			className={fieldClass}
			disabled={disabled}
			max={max}
			min={min}
			step={step}
			value={text}
			onChange={(event) => {
				const next = event.target.value;
				setText(next);
				const parsed = parseRequiredNumber(next);
				emitted.current = parsed;
				onChange(parsed);
			}}
		/>
	);
}

export function OptionalPolicyNumberField({
	max,
	min,
	onChange,
	placeholder,
	step,
	value,
}: {
	readonly max?: number;
	readonly min?: number;
	readonly onChange: (value: number | undefined) => void;
	readonly placeholder?: string;
	readonly step?: number;
	readonly value: number | undefined;
}) {
	const [text, setText] = useState(() =>
		value !== undefined && Number.isFinite(value) ? String(value) : "",
	);
	const emitted = useRef<number | undefined>(value);
	if (!Object.is(value, emitted.current)) {
		emitted.current = value;
		setText(value !== undefined && Number.isFinite(value) ? String(value) : "");
	}
	const valid =
		value === undefined ||
		isPolicyNumberValid(value, {
			...(max === undefined ? {} : { max }),
			...(min === undefined ? {} : { min }),
		});

	return (
		<input
			type="number"
			aria-invalid={!valid}
			className={fieldClass}
			max={max}
			min={min}
			placeholder={placeholder}
			step={step}
			value={text}
			onChange={(event) => {
				const next = event.target.value;
				setText(next);
				const parsed = parseOptionalNumber(next);
				emitted.current = parsed;
				onChange(parsed);
			}}
		/>
	);
}

/**
 * Textarea for string-list policy overrides that preserves raw separators and newlines
 * while editing, only synchronizing from `value` when an external change arrives
 * (save, discard, section reset, or refetch).
 */
export function PolicyListTextArea({
	onChange,
	parse,
	separator,
	value,
}: {
	readonly onChange: (values: string[] | undefined) => void;
	readonly parse: (raw: string) => string[] | undefined;
	readonly separator: string;
	readonly value: readonly string[] | undefined;
}) {
	const serialized = JSON.stringify(value ?? null);
	const [text, setText] = useState(() => formatListDraft(value, separator));
	const emitted = useRef(serialized);
	if (serialized !== emitted.current) {
		emitted.current = serialized;
		setText(formatListDraft(value, separator));
	}

	return (
		<textarea
			className={textareaClass}
			value={text}
			onChange={(event) => {
				const next = event.target.value;
				setText(next);
				const parsed = parse(next);
				emitted.current = JSON.stringify(parsed ?? null);
				onChange(parsed);
			}}
		/>
	);
}
