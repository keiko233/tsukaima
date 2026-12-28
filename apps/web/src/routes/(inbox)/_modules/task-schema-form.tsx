"use client";

import {
	Checkbox,
	Field,
	Input,
	NumberInput,
	RadioGroup,
	Select,
	SelectContent,
	SelectItem,
	SelectList,
	SelectTrigger,
	SelectValue,
	Textarea,
} from "@tsukaima/ui";
import { m } from "@/paraglide/messages";
import type { ParsedTaskSchema, TaskSchemaValues } from "./task-schema";

export function TaskSchemaForm({
	disabled,
	errors,
	onRawTextChange,
	onValueChange,
	parsed,
	rawError,
	rawText,
	values,
}: {
	readonly disabled: boolean;
	readonly errors: Record<string, string>;
	readonly onRawTextChange: (value: string) => void;
	readonly onValueChange: (name: string, value: unknown) => void;
	readonly parsed: ParsedTaskSchema;
	readonly rawError?: string;
	readonly rawText: string;
	readonly values: TaskSchemaValues;
}) {
	if (parsed.mode === "empty-object") {
		return (
			<p className="text-sm text-muted-foreground">{m.inbox_schema_empty_object_hint()}</p>
		);
	}

	if (parsed.mode === "raw") {
		const isJson = parsed.format === "json-object";
		return (
			<div data-schema-raw="true">
				<Field
					label={isJson ? m.inbox_schema_answer_json_label() : m.inbox_schema_answer_label()}
					{...(rawError === undefined ? {} : { error: rawError })}
					required={!isJson}
				>
					<Textarea
						mono={isJson}
						value={rawText}
						onValueChange={onRawTextChange}
						disabled={disabled}
						invalid={rawError !== undefined}
						placeholder={isJson ? "{}" : undefined}
					/>
				</Field>
			</div>
		);
	}

	return (
		<div className="flex flex-col gap-4">
			{parsed.properties.map((prop) => {
				const fieldError = errors[prop.name];
				const commonFieldProps = {
					label: prop.label,
					required: prop.required,
					...(fieldError !== undefined
						? { error: fieldError }
						: prop.description !== undefined
							? { hint: prop.description }
							: {}),
				};

				if (prop.kind === "string") {
					return (
						<div key={prop.name} data-schema-field={prop.name}>
							<Field {...commonFieldProps}>
								<Input
									value={typeof values[prop.name] === "string" ? (values[prop.name] as string) : ""}
									onValueChange={(next) => onValueChange(prop.name, next)}
									disabled={disabled}
									invalid={fieldError !== undefined}
								/>
							</Field>
						</div>
					);
				}

				if (prop.kind === "string-enum-radio") {
					return (
						<div key={prop.name} data-schema-field={prop.name}>
							<Field {...commonFieldProps}>
								<RadioGroup
									value={typeof values[prop.name] === "string" ? (values[prop.name] as string) : ""}
									onValueChange={(next) => onValueChange(prop.name, next)}
									disabled={disabled}
									options={(prop.enumValues ?? []).map((entry) => ({
										value: entry,
										label: entry,
									}))}
								/>
							</Field>
						</div>
					);
				}

				if (prop.kind === "string-enum-select") {
					const current =
						typeof values[prop.name] === "string" && (values[prop.name] as string).length > 0
							? (values[prop.name] as string)
							: null;
					return (
						<div key={prop.name} data-schema-field={prop.name}>
							<Field {...commonFieldProps}>
								<Select
									value={current}
									onValueChange={(next) => onValueChange(prop.name, next)}
									disabled={disabled}
								>
									<SelectTrigger invalid={fieldError !== undefined}>
										<SelectValue placeholder={m.inbox_schema_select_placeholder()} />
									</SelectTrigger>
									<SelectContent>
										<SelectList>
											{(prop.enumValues ?? []).map((entry) => (
												<SelectItem key={entry} value={entry} label={entry}>
													{entry}
												</SelectItem>
											))}
										</SelectList>
									</SelectContent>
								</Select>
							</Field>
						</div>
					);
				}

				if (prop.kind === "boolean") {
					return (
						<div key={prop.name} data-schema-field={prop.name}>
							<Checkbox
								checked={values[prop.name] === true}
								onCheckedChange={(checked) => onValueChange(prop.name, checked)}
								disabled={disabled}
								label={prop.label}
								{...(prop.description === undefined ? {} : { description: prop.description })}
							/>
						</div>
					);
				}

				if (prop.kind === "number") {
					const num =
						typeof values[prop.name] === "number" ? (values[prop.name] as number) : Number.NaN;
					return (
						<div key={prop.name} data-schema-field={prop.name}>
							<Field {...commonFieldProps}>
								<NumberInput
									value={num}
									onValueChange={(next) => onValueChange(prop.name, next)}
									unit=""
									{...(prop.min === undefined ? {} : { min: prop.min })}
									{...(prop.max === undefined ? {} : { max: prop.max })}
									step={prop.integer ? 1 : 0.1}
									disabled={disabled}
									invalid={fieldError !== undefined}
								/>
							</Field>
						</div>
					);
				}

				if (prop.kind === "array-enum") {
					const selected = new Set(
						Array.isArray(values[prop.name]) ? (values[prop.name] as string[]) : [],
					);
					return (
						<div key={prop.name} data-schema-field={prop.name}>
							<Field {...commonFieldProps}>
								<div className="flex flex-col gap-2">
									{(prop.enumValues ?? []).map((entry) => (
										<Checkbox
											key={entry}
											checked={selected.has(entry)}
											disabled={disabled}
											label={entry}
											onCheckedChange={(checked) => {
												const next = new Set(selected);
												if (checked) next.add(entry);
												else next.delete(entry);
												onValueChange(prop.name, [...next]);
											}}
										/>
									))}
								</div>
							</Field>
						</div>
					);
				}

				return (
					<div key={prop.name} data-schema-field={prop.name}>
						<Field {...commonFieldProps}>
							<Textarea
								mono
								value={typeof values[prop.name] === "string" ? (values[prop.name] as string) : ""}
								onValueChange={(next) => onValueChange(prop.name, next)}
								disabled={disabled}
								invalid={fieldError !== undefined}
							/>
						</Field>
					</div>
				);
			})}
		</div>
	);
}
