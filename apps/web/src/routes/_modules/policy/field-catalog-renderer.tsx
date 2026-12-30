"use client";

import {
	quietHoursSchema,
	type ConversationPolicy,
	type QuietHoursPolicy,
} from "@tsukaima/contracts";
import {
	Input,
	NumberInput,
	PreferenceRow,
	SegmentedControl,
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
	Switch,
	Textarea,
} from "@tsukaima/ui";
import { m } from "@/paraglide/messages";
import {
	getPolicyPath,
	policyValuesEqual,
	setPolicyPath,
	type PolicyCatalogField,
} from "./field-catalog";
import { formatListDraft, parseAllowedTools, parseStopSequences } from "./policy-draft";

const HOURS = Array.from({ length: 24 }, (_, hour) => String(hour));

function formatHour(hour: number): string {
	return `${String(hour).padStart(2, "0")}:00`;
}

export function normalizeQuietHours(
	value: Partial<QuietHoursPolicy> | undefined,
): QuietHoursPolicy {
	const defaults = quietHoursSchema.parse({});
	return {
		enabled: value?.enabled ?? defaults.enabled,
		startHour: value?.startHour ?? defaults.startHour,
		endHour: value?.endHour ?? defaults.endHour,
	};
}

function numberError(
	value: number | undefined,
	field: PolicyCatalogField,
): string | undefined {
	if (value === undefined) return field.optional ? undefined : m.chats_policy_invalid_number_generic();
	if (!Number.isFinite(value)) return m.chats_policy_invalid_number_generic();
	if (field.min !== undefined && field.max !== undefined && (value < field.min || value > field.max)) {
		return m.chats_policy_invalid_number({ min: field.min, max: field.max });
	}
	if (field.min !== undefined && value < field.min) {
		return m.chats_policy_invalid_number_min({ min: field.min });
	}
	return undefined;
}

export function PolicyFieldRow({
	field,
	draft,
	baseline,
	disabled = false,
	onChange,
	onSwitchImmediate,
	modifiedText,
}: {
	readonly field: PolicyCatalogField;
	readonly draft: ConversationPolicy;
	readonly baseline: ConversationPolicy;
	readonly disabled?: boolean;
	readonly onChange: (next: ConversationPolicy) => void;
	readonly onSwitchImmediate?:
		| ((path: string, value: boolean | QuietHoursPolicy) => void)
		| undefined;
	readonly modifiedText?: ((field: PolicyCatalogField, baselineValue: unknown) => string) | undefined;
}) {
	const value = getPolicyPath(draft, field.key);
	const baseValue = getPolicyPath(baseline, field.key);
	const modified = !policyValuesEqual(value, baseValue);
	const label = field.label();
	const hint = field.hint?.();
	const badgeText = modified
		? modifiedText
			? modifiedText(field, baseValue)
			: m.chats_behaviour_modified()
		: undefined;
	const modifiedProps =
		modified && badgeText !== undefined
			? {
					text: badgeText,
					onReset: () => onChange(setPolicyPath(draft, field.key, baseValue)),
				}
			: undefined;

	if (field.kind === "switch") {
		const checked = Boolean(value);
		return (
			<PreferenceRow
				label={label}
				hint={hint}
				modified={modified && badgeText !== undefined ? { text: badgeText } : undefined}
			>
				<Switch
					aria-label={label}
					checked={checked}
					disabled={disabled}
					onCheckedChange={(next) => {
						if (onSwitchImmediate) onSwitchImmediate(field.key, next);
						else onChange(setPolicyPath(draft, field.key, next));
					}}
				/>
			</PreferenceRow>
		);
	}

	if (field.kind === "select") {
		const stringValue = typeof value === "string" ? value : "";
		if (field.control === "segmented") {
			return (
				<PreferenceRow label={label} hint={hint} modified={modifiedProps} align="center">
					<SegmentedControl
						size="sm"
						aria-label={label}
						disabled={disabled}
						value={stringValue}
						onValueChange={(next) => onChange(setPolicyPath(draft, field.key, next))}
						options={(field.options ?? []).map((option) => ({
							value: option.value,
							label: option.label(),
						}))}
					/>
				</PreferenceRow>
			);
		}
		return (
			<PreferenceRow label={label} hint={hint} modified={modifiedProps}>
				<Select
					value={stringValue}
					disabled={disabled}
					onValueChange={(next) => onChange(setPolicyPath(draft, field.key, next))}
				>
					<SelectTrigger aria-label={label} size="sm" className="min-w-36">
						<SelectValue />
					</SelectTrigger>
					<SelectContent>
						{(field.options ?? []).map((option) => (
							<SelectItem key={option.value} value={option.value} label={option.label()}>
								{option.label()}
							</SelectItem>
						))}
					</SelectContent>
				</Select>
			</PreferenceRow>
		);
	}

	if (field.kind === "number") {
		const scale = field.displayScale ?? 1;
		const displayValue =
			typeof value === "number" && Number.isFinite(value)
				? Math.round(value * scale * 1000) / 1000
				: undefined;
		const error = numberError(displayValue, field);
		return (
			<PreferenceRow label={label} hint={hint} modified={modifiedProps} align="center">
				<div className="flex flex-col items-end gap-1">
					{field.optional ? (
						<Input
							type="number"
							aria-label={label}
							className="w-32"
							disabled={disabled}
							value={displayValue === undefined ? "" : String(displayValue)}
							onValueChange={(raw) => {
								if (raw.trim().length === 0) {
									onChange(setPolicyPath(draft, field.key, undefined));
									return;
								}
								const parsed = Number(raw);
								if (!Number.isFinite(parsed)) {
									onChange(setPolicyPath(draft, field.key, Number.NaN));
									return;
								}
								const stored = scale === 1 ? parsed : Math.round(parsed / scale);
								onChange(setPolicyPath(draft, field.key, stored));
							}}
						/>
					) : (
						<NumberInput
							aria-label={label}
							size="sm"
							className="w-32"
							disabled={disabled}
							value={displayValue ?? Number.NaN}
							unit={field.unit ? field.unit() : ""}
							invalid={error !== undefined}
							{...(field.min === undefined ? {} : { min: field.min })}
							{...(field.max === undefined ? {} : { max: field.max })}
							{...(field.step === undefined ? {} : { step: field.step })}
							onValueChange={(next) => {
								if (!Number.isFinite(next)) {
									onChange(setPolicyPath(draft, field.key, Number.NaN));
									return;
								}
								const stored = scale === 1 ? next : Math.round(next / scale);
								onChange(setPolicyPath(draft, field.key, stored));
							}}
						/>
					)}
					{error ? <p className="text-xs text-destructive">{error}</p> : null}
				</div>
			</PreferenceRow>
		);
	}

	if (field.kind === "quiet-hours") {
		const quiet = normalizeQuietHours(value as Partial<QuietHoursPolicy> | undefined);
		const updateQuiet = (patch: Partial<QuietHoursPolicy>) => {
			onChange(setPolicyPath(draft, field.key, { ...quiet, ...patch }));
		};
		return (
			<PreferenceRow label={label} hint={hint} modified={modifiedProps} align="center">
				<div className="flex flex-wrap items-center justify-end gap-2">
					{quiet.enabled ? (
						<div className="flex items-center gap-1.5 touch:gap-2">
							<Select
								value={String(quiet.startHour)}
								disabled={disabled}
								onValueChange={(hour) => updateQuiet({ startHour: Number(hour) })}
							>
								<SelectTrigger aria-label={m.policy_quiet_start()} size="sm" className="w-24">
									<SelectValue />
								</SelectTrigger>
								<SelectContent>
									{HOURS.map((hour) => (
										<SelectItem key={hour} value={hour} label={formatHour(Number(hour))}>
											{formatHour(Number(hour))}
										</SelectItem>
									))}
								</SelectContent>
							</Select>
							<span className="text-xs text-muted-foreground">
								{m.settings_sessions_quiet_to()}
							</span>
							<Select
								value={String(quiet.endHour)}
								disabled={disabled}
								onValueChange={(hour) => updateQuiet({ endHour: Number(hour) })}
							>
								<SelectTrigger aria-label={m.policy_quiet_end()} size="sm" className="w-24">
									<SelectValue />
								</SelectTrigger>
								<SelectContent>
									{HOURS.map((hour) => (
										<SelectItem key={hour} value={hour} label={formatHour(Number(hour))}>
											{formatHour(Number(hour))}
										</SelectItem>
									))}
								</SelectContent>
							</Select>
						</div>
					) : null}
					<Switch
						aria-label={label}
						checked={quiet.enabled}
						disabled={disabled}
						onCheckedChange={(checked) => {
							const nextQuiet: QuietHoursPolicy = { ...quiet, enabled: checked };
							if (onSwitchImmediate) {
								onSwitchImmediate(field.key, nextQuiet);
							} else {
								onChange(setPolicyPath(draft, field.key, nextQuiet));
							}
						}}
					/>
				</div>
			</PreferenceRow>
		);
	}

	if (field.kind === "list-comma" || field.kind === "list-lines") {
		const isLines = field.kind === "list-lines";
		const list = Array.isArray(value) ? (value as string[]) : undefined;
		return (
			<PreferenceRow label={label} hint={hint} modified={modifiedProps} align="start">
				<Textarea
					aria-label={label}
					className="w-full min-w-44"
					disabled={disabled}
					value={formatListDraft(list, isLines ? "\n" : ", ")}
					onValueChange={(raw) => {
						const parsed = isLines ? parseStopSequences(raw) : parseAllowedTools(raw);
						const next =
							parsed === undefined
								? field.optional
									? undefined
									: []
								: field.maxItems !== undefined
									? parsed.slice(0, field.maxItems)
									: parsed;
						onChange(setPolicyPath(draft, field.key, next));
					}}
				/>
			</PreferenceRow>
		);
	}

	const textValue = typeof value === "string" ? value : "";
	return (
		<PreferenceRow label={label} hint={hint} modified={modifiedProps}>
			<Input
				aria-label={label}
				className="w-44"
				disabled={disabled}
				value={textValue}
				onValueChange={(raw) => {
					const trimmed = raw.trim();
					onChange(
						setPolicyPath(
							draft,
							field.key,
							field.optional && trimmed.length === 0 ? undefined : raw,
						),
					);
				}}
			/>
		</PreferenceRow>
	);
}
