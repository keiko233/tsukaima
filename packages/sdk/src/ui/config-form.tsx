"use client";

import { PreferenceRow } from "@tsukaima/ui/components/preference-row";
import {
	Select,
	SelectContent,
	SelectItem,
	SelectTrigger,
	SelectValue,
} from "@tsukaima/ui/components/select";
import { Switch } from "@tsukaima/ui/components/switch";
import { Input } from "@tsukaima/ui/components/input";
import { SaveBar } from "@tsukaima/ui/components/save-bar";
import { Tag } from "@tsukaima/ui/components/tag";
import { isPlainObject } from "es-toolkit";
import { useEffect, useId, useState, type ReactNode } from "react";
import { CodeBlock } from "./components.tsx";
import {
	controlFor,
	type JsonSchemaNode,
	parseDraft,
	schemaProperties as properties,
} from "./config-schema.ts";

export interface PluginConfigGroup {
	/** Message key or literal shown as the group heading. */
	readonly title?: string;
	readonly titleKey?: string;
	readonly keys: readonly string[];
}

/**
 * Turns the form's draft strings into the patch sent to `admin.plugins.updateConfig`.
 * Untouched fields are omitted so the host keeps their stored value; a cleared field
 * becomes `null`, which the settings store treats as "delete and fall back".
 */
export function buildConfigPatch(
	schema: Record<string, unknown> | undefined,
	draft: Record<string, string>,
): Record<string, unknown> {
	const patch: Record<string, unknown> = {};
	for (const [key, field] of Object.entries(properties(schema))) {
		const control = controlFor(field);
		if (control.kind === "object") {
			const nested: Record<string, unknown> = {};
			let touched = false;
			for (const [subKey, subField] of Object.entries(control.properties)) {
				const next = draft[`${key}.${subKey}`];
				if (next === undefined) continue;
				touched = true;
				const parsed = parseDraft(next, controlFor(subField));
				if (parsed !== undefined) nested[subKey] = parsed;
			}
			if (touched) patch[key] = Object.keys(nested).length === 0 ? null : nested;
			continue;
		}
		if (control.kind === "boolean" && control.detail !== undefined) {
			const next = draft[key];
			if (next === undefined) continue;
			if (next !== "true") {
				patch[key] = false;
				continue;
			}
			const nested: Record<string, unknown> = {};
			for (const [subKey, subField] of Object.entries(control.detail)) {
				const subNext = draft[`${key}.${subKey}`];
				if (subNext === undefined) continue;
				const parsed = parseDraft(subNext, controlFor(subField));
				if (parsed !== undefined) nested[subKey] = parsed;
			}
			patch[key] = Object.keys(nested).length === 0 ? true : nested;
			continue;
		}
		const next = draft[key];
		if (next === undefined) continue;
		patch[key] = parseDraft(next, control) ?? null;
	}
	return patch;
}

export interface PluginConfigFormProps {
	readonly schema?: Record<string, unknown>;
	readonly value: Record<string, unknown>;
	readonly secretsSet?: readonly string[];
	readonly secretKeys?: readonly string[];
	readonly saving?: boolean;
	readonly disabled?: boolean;
	/** Object name registered with UnsavedChangesGuard while dirty. */
	readonly name?: string;
	readonly onSave: (patch: Record<string, unknown>) => Promise<void> | void;
	/**
	 * Resolves schema `titleKey`, `descriptionKey`, `enumLabels`, and group `titleKey`
	 * entries against the plugin's own message catalog. Without it the English
	 * `title`/`description` literals are shown.
	 */
	readonly translate?: (key: string) => string;
	/** Optional field grouping; keys that are not listed are appended at the end. */
	readonly groups?: readonly PluginConfigGroup[];
	readonly labels?: {
		readonly save?: string;
		readonly discard?: string;
		readonly unsaved?: string;
		readonly configured?: string;
		readonly configuredBadge?: string;
		readonly unset?: string;
		readonly empty?: string;
		readonly unsupported?: string;
	};
}

/**
 * JSON-schema-driven configuration form. Supported field types: string, number/integer,
 * boolean, string enums, arrays of strings (comma separated), nested objects with scalar
 * properties, and `anyOf` boolean-or-object shapes (rendered as a switch).
 *
 * Fields can carry localized copy through `titleKey`/`descriptionKey` (message keys) and
 * `enumLabels` (option value -> message key); the literal `title`/`description` stay as the
 * fallback when no translator is provided.
 */
export function PluginConfigForm({
	schema,
	value,
	secretsSet = [],
	secretKeys = [],
	saving = false,
	disabled = false,
	name,
	onSave,
	translate,
	groups,
	labels = {},
}: PluginConfigFormProps) {
	const fields = properties(schema);
	const keys = Object.keys(fields);
	const formId = useId();
	const [draft, setDraft] = useState<Record<string, string>>({});
	// A refetch hands back a new object with the same content. Keying on the serialized value
	// keeps the typed draft instead of wiping it whenever the query returns.
	const valueKey = JSON.stringify(value);
	useEffect(() => {
		setDraft({});
	}, [valueKey]);
	const dirty = Object.keys(draft).length > 0;

	if (keys.length === 0) {
		return (
			<p className="text-xs text-muted-foreground">{labels.empty ?? "No configurable fields."}</p>
		);
	}

	const copy = (key: string | undefined, literal: string | undefined): string | undefined => {
		if (key === undefined) return literal;
		if (translate !== undefined) {
			const resolved = translate(key);
			if (resolved !== key) return resolved;
		}
		return literal ?? key;
	};

	const setField = (draftKey: string, next: string) =>
		setDraft((previous) => ({ ...previous, [draftKey]: next }));

	const draftText = (draftKey: string, field: JsonSchemaNode, current: unknown): string => {
		const control = controlFor(field);
		const next = draft[draftKey];
		if (next !== undefined) return next;
		const fallbackText =
			typeof field.default === "string" || typeof field.default === "number"
				? String(field.default)
				: undefined;
		switch (control.kind) {
			case "boolean":
				return String(typeof current === "boolean" ? current : control.fallback);
			case "stringArray":
				return Array.isArray(current) ? current.map((item) => String(item)).join(", ") : "";
			case "object":
			case "unsupported":
				return "";
			default:
				if (typeof current === "string" || typeof current === "number") return String(current);
				return fallbackText ?? "";
		}
	};

	const save = async (): Promise<boolean> => {
		try {
			await onSave(buildConfigPatch(schema, draft));
		} catch {
			// The host reports the failure; keep the draft so the edits are not lost.
			return false;
		}
		setDraft({});
		return true;
	};

	function renderNested(
		draftKey: string,
		nested: Record<string, JsonSchemaNode>,
		current: unknown,
	): ReactNode {
		const nestedCurrent = isPlainObject(current) ? current : {};
		return (
			<div className="ms-3 flex flex-col gap-2 border-s-2 border-border ps-4">
				{Object.entries(nested).map(([key, field]) =>
					renderField(`${draftKey}.${key}`, field, nestedCurrent[key], false, key),
				)}
			</div>
		);
	}

	function renderField(
		draftKey: string,
		field: JsonSchemaNode,
		current: unknown,
		secret: boolean,
		fallbackLabel = draftKey,
	): ReactNode {
		const control = controlFor(field);
		const currentText = draftText(draftKey, field, current);
		const configured = secret && secretsSet.includes(draftKey);
		const label = copy(field.titleKey, field.title) ?? fallbackLabel;
		const hint = copy(field.descriptionKey, field.description);
		const fieldKey = encodeURIComponent(JSON.stringify(draftKey));
		const id = `${formId}-field-${fieldKey}`;
		const hintId = `${formId}-hint-${fieldKey}`;
		const a11y = { id, ...(hint === undefined ? {} : { "aria-describedby": hintId }) };
		const enabled = currentText === "true";
		let input: ReactNode;
		let detail: ReactNode;
		if (control.kind === "boolean") {
			input = (
				<Switch
					{...a11y}
					aria-label={label}
					checked={enabled}
					disabled={disabled}
					onCheckedChange={(checked) => setField(draftKey, String(checked))}
				/>
			);
			if (enabled && control.detail !== undefined)
				detail = renderNested(draftKey, control.detail, current);
		} else if (control.kind === "enum") {
			const optionLabel = (option: string) => copy(control.labels?.[option], undefined) ?? option;
			input = (
				<Select
					value={currentText || null}
					disabled={disabled}
					itemToLabel={optionLabel}
					onValueChange={(next) => setField(draftKey, next)}
				>
					<SelectTrigger {...a11y} aria-label={label} className="w-full sm:min-w-40">
						<SelectValue />
					</SelectTrigger>
					<SelectContent keepMounted>
						{control.options.map((option) => (
							<SelectItem key={option} value={option}>
								{optionLabel(option)}
							</SelectItem>
						))}
					</SelectContent>
				</Select>
			);
		} else if (control.kind === "object") {
			detail = renderNested(draftKey, control.properties, current);
		} else if (control.kind === "unsupported") {
			detail = (
				<div className="flex flex-col gap-1 pb-2">
					<p className="text-xs text-muted-foreground">
						{labels.unsupported ?? "Edit this value in the plugin configuration JSON."}
					</p>
					{current === undefined ? null : <CodeBlock>{JSON.stringify(current, null, 2)}</CodeBlock>}
				</div>
			);
		} else {
			input = (
				<div className="flex w-full items-center gap-2 sm:w-auto">
					{configured && currentText.length === 0 && labels.configuredBadge ? (
						<Tag>{labels.configuredBadge}</Tag>
					) : null}
					<Input
						{...a11y}
						disabled={disabled}
						className="w-full sm:w-56"
						type={secret ? "password" : control.kind === "number" ? "number" : "text"}
						placeholder={
							configured
								? (labels.configured ?? "Configured; enter a new value to replace it")
								: secret
									? (labels.unset ?? "Not configured")
									: undefined
						}
						value={currentText}
						onValueChange={(next) => setField(draftKey, next)}
					/>
				</div>
			);
		}
		const hasDetails =
			detail !== undefined || (control.kind === "boolean" && control.detail !== undefined);
		const row = (
			<PreferenceRow
				key={draftKey}
				label={label}
				hint={hint}
				hintId={hintId}
				{...(hasDetails ? { className: "border-b-0" } : {})}
				{...(input === undefined ? {} : { htmlFor: id })}
			>
				{input}
			</PreferenceRow>
		);
		return hasDetails ? (
			<div key={draftKey} className="border-b border-border last:border-b-0">
				{row}
				{detail}
			</div>
		) : (
			row
		);
	}

	const grouped: { readonly heading: string | undefined; readonly keys: readonly string[] }[] =
		groups === undefined || groups.length === 0
			? [{ heading: undefined, keys }]
			: [
					...groups.map((group) => ({
						heading: copy(group.titleKey, group.title),
						keys: group.keys.filter((key) => key in fields),
					})),
					{
						heading: undefined,
						keys: keys.filter((key) => !groups.some((group) => group.keys.includes(key))),
					},
				].filter((group) => group.keys.length > 0);

	return (
		<div className="flex flex-col gap-5">
			{grouped.map((group) => (
				<section key={JSON.stringify([group.heading, group.keys])}>
					{group.heading === undefined ? null : (
						<h4 className="px-4 pt-3 pb-1 text-sm font-medium text-muted-foreground">
							{group.heading}
						</h4>
					)}
					{group.keys.map((key) =>
						renderField(key, fields[key] ?? {}, value[key], secretKeys.includes(key)),
					)}
				</section>
			))}
			<SaveBar
				dirtyCount={dirty ? Object.keys(draft).length : 0}
				saving={saving}
				disabled={disabled}
				{...(name === undefined ? { onSave: () => void save() } : { name, onSave: save })}
				{...(labels.save === undefined ? {} : { saveLabel: labels.save })}
				{...(dirty && labels.unsaved !== undefined ? { message: labels.unsaved } : {})}
				labels={{
					...(labels.save === undefined ? {} : { save: labels.save }),
					...(labels.discard === undefined ? {} : { discard: labels.discard }),
				}}
				onDiscard={() => setDraft({})}
			/>
		</div>
	);
}
