"use client";

import type { ModelCatalogEntry, ModelSelection, ThinkingLevel } from "@tsukaima/contracts";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "@tsukaima/ui";
import { m } from "@/paraglide/messages";
import {
	modelOptionLabel,
	modelSelectionKey,
	parseModelSelectionKey,
	THINKING_LEVELS,
	thinkingLevelLabel,
} from "../../_modules/policy/conversation-policy-fields";

/** Sentinel for "no explicit choice": the select item that clears the setting. */
const UNSET = "__unset__";

interface ControlProps {
	readonly ariaLabel?: string;
	readonly disabled: boolean;
	readonly id?: string;
}

function triggerProps({ ariaLabel, id }: ControlProps) {
	return {
		...(ariaLabel === undefined ? {} : { "aria-label": ariaLabel }),
		...(id === undefined ? {} : { id }),
	};
}

/** Model picker keyed by provider + model id; `noneLabel` is the "use the default" entry. */
export function SelectionPicker({
	models,
	noneLabel,
	onChange,
	unavailableLabel,
	value,
	...control
}: ControlProps & {
	readonly models: readonly ModelCatalogEntry[];
	readonly noneLabel: string;
	readonly onChange: (value: ModelSelection | undefined) => void;
	readonly unavailableLabel: string;
	readonly value: ModelSelection | undefined;
}) {
	const missing =
		value !== undefined &&
		!models.some((model) => model.id === value.modelId && model.providerId === value.providerId);
	return (
		<Select
			disabled={control.disabled}
			value={value === undefined ? UNSET : modelSelectionKey(value)}
			onValueChange={(next) => onChange(next === UNSET ? undefined : parseModelSelectionKey(next))}
		>
			<SelectTrigger {...triggerProps(control)} className="w-full font-mono">
				<SelectValue />
			</SelectTrigger>
			<SelectContent>
				<SelectItem value={UNSET}>{noneLabel}</SelectItem>
				{models.map((model) => (
					<SelectItem
						key={`${model.providerId}:${model.id}`}
						value={modelSelectionKey({ modelId: model.id, providerId: model.providerId })}
					>
						{modelOptionLabel(model)}
					</SelectItem>
				))}
				{missing && value !== undefined ? (
					<SelectItem
						value={modelSelectionKey(value)}
						label={`${value.modelId} · ${unavailableLabel}`}
					>
						{value.modelId} · {unavailableLabel}
					</SelectItem>
				) : null}
			</SelectContent>
		</Select>
	);
}

/** Model picker for settings stored as a bare model id (sidechat, gate, memory). */
export function ModelIdPicker({
	noneLabel,
	onChange,
	options,
	unavailableLabel,
	value,
	...control
}: ControlProps & {
	readonly noneLabel: string;
	readonly onChange: (value: string | null) => void;
	readonly options: readonly { readonly label: string; readonly value: string }[];
	readonly unavailableLabel: string;
	readonly value: string | undefined;
}) {
	const missing = value !== undefined && !options.some((option) => option.value === value);
	return (
		<Select
			disabled={control.disabled}
			value={value ?? UNSET}
			onValueChange={(next) => {
				const resolved = next === UNSET ? null : next;
				if ((resolved ?? undefined) === value) return;
				onChange(resolved);
			}}
		>
			<SelectTrigger {...triggerProps(control)} className="w-full font-mono">
				<SelectValue />
			</SelectTrigger>
			<SelectContent>
				<SelectItem value={UNSET}>{noneLabel}</SelectItem>
				{options.map((option) => (
					<SelectItem key={option.value} value={option.value} label={option.label}>
						{option.label}
					</SelectItem>
				))}
				{missing && value !== undefined ? (
					<SelectItem value={value} label={`${value} · ${unavailableLabel}`}>
						{value} · {unavailableLabel}
					</SelectItem>
				) : null}
			</SelectContent>
		</Select>
	);
}

export function ThinkingPicker({
	onChange,
	value,
	...control
}: ControlProps & {
	readonly onChange: (value: ThinkingLevel | null) => void;
	readonly value: ThinkingLevel | undefined;
}) {
	return (
		<Select
			disabled={control.disabled}
			value={value ?? UNSET}
			onValueChange={(next) => onChange(next === UNSET ? null : (next as ThinkingLevel))}
		>
			<SelectTrigger {...triggerProps(control)} className="w-full sm:w-28">
				<SelectValue />
			</SelectTrigger>
			<SelectContent>
				<SelectItem value={UNSET}>{m.effort_default()}</SelectItem>
				{THINKING_LEVELS.map((level) => (
					<SelectItem key={level} value={level}>
						{thinkingLevelLabel(level)}
					</SelectItem>
				))}
			</SelectContent>
		</Select>
	);
}
