"use client";

import { Link } from "@tanstack/react-router";
import type { DataHygieneScope, DataHygieneSpawnOutput } from "@tsukaima/contracts";
import {
	EditorialSelect,
	EditorialSelectContent,
	EditorialSelectTrigger,
	EditorialSelectValue,
	EditorialSwitch,
	PreferenceRow,
} from "@tsukaima/ui";
import type { ReactNode } from "react";
import { m } from "@/paraglide/messages";
import { NumberField } from "../../_modules/ui/number-field";

export const numberInputClass =
	"h-8 w-28 rounded-md border border-line2 bg-card px-2 text-end font-mono text-[13px] text-ink tabular-nums outline-none focus-visible:ring-2 focus-visible:ring-ring";
export const textareaClass =
	"block w-full resize-y rounded-md border border-line2 bg-card p-3 text-[13px] leading-5 text-ink outline-none focus-visible:ring-2 focus-visible:ring-ring";

const amountFormatter = new Intl.NumberFormat();
const dateTimeFormatter = new Intl.DateTimeFormat(undefined, {
	dateStyle: "medium",
	timeStyle: "short",
});

export function formatAmount(value: number): string {
	return amountFormatter.format(value);
}

export function formatDateMs(value: number | null, fallback: string): string {
	return value === null ? fallback : dateTimeFormatter.format(new Date(value));
}

export function SpawnNotice({ output }: { output: DataHygieneSpawnOutput }) {
	return (
		<span>
			{m.hygiene_spawn_scope({ scope: scopeLabel(output.scope) })}{" "}
			<Link
				className="font-medium text-accent-ink underline underline-offset-2"
				params={{ sessionId: output.sessionId }}
				to="/workspace/$sessionId"
			>
				{m.hygiene_open_session()}
			</Link>
		</span>
	);
}

export function scopeLabel(scope: DataHygieneScope): string {
	switch (scope) {
		case "all":
			return m.hygiene_scope_all();
		case "memory":
			return m.hygiene_scope_memory();
		case "sticker":
			return m.hygiene_scope_sticker();
		case "runtime":
			return m.hygiene_scope_runtime();
	}
}

export function NumberSetting({
	id,
	label,
	max,
	min,
	onChange,
	value,
}: {
	id: string;
	label: string;
	max: number;
	min: number;
	onChange: (value: number) => void;
	value: number;
}) {
	const valid = Number.isInteger(value) && value >= min && value <= max;
	return (
		<PreferenceRow label={label} htmlFor={id}>
			<div className="flex justify-end">
				<NumberField
					className={numberInputClass}
					id={id}
					invalid={!valid}
					max={max}
					min={min}
					value={value}
					onChange={onChange}
				/>
			</div>
			{valid ? null : (
				<span className="basis-full text-xs text-destructive">
					{m.hygiene_validation_range({
						min,
						max,
						current: Number.isFinite(value) ? value : "—",
					})}
				</span>
			)}
		</PreferenceRow>
	);
}

export function SelectSetting<Value extends string>({
	children,
	id,
	label,
	onChange,
	value,
}: {
	children: ReactNode;
	id: string;
	label: string;
	onChange: (value: Value) => void;
	value: Value;
}) {
	return (
		<PreferenceRow label={label} htmlFor={id}>
			<EditorialSelect value={value} onValueChange={onChange}>
				<EditorialSelectTrigger className="w-full" id={id}>
					<EditorialSelectValue />
				</EditorialSelectTrigger>
				<EditorialSelectContent>{children}</EditorialSelectContent>
			</EditorialSelect>
		</PreferenceRow>
	);
}

export function ToggleSetting({
	checked,
	id,
	label,
	onChange,
}: {
	checked: boolean;
	id: string;
	label: string;
	onChange: (value: boolean) => void;
}) {
	return (
		<PreferenceRow label={label} htmlFor={id}>
			<EditorialSwitch checked={checked} id={id} onCheckedChange={onChange} />
		</PreferenceRow>
	);
}
