import { m } from "@/paraglide/messages";

export type SchemaPropertyKind =
	| "string"
	| "string-enum-radio"
	| "string-enum-select"
	| "boolean"
	| "number"
	| "array-enum"
	| "json";

export interface ParsedSchemaProperty {
	readonly name: string;
	readonly label: string;
	readonly description?: string;
	readonly required: boolean;
	readonly kind: SchemaPropertyKind;
	readonly enumValues?: readonly string[];
	readonly min?: number;
	readonly max?: number;
	readonly integer?: boolean;
}

export type ParsedTaskSchema =
	| {
			readonly mode: "object";
			readonly properties: readonly ParsedSchemaProperty[];
	  }
	| {
			readonly mode: "empty-object";
	  }
	| {
			readonly mode: "raw";
			readonly format: "json-object" | "text";
	  };

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readStringEnum(value: unknown): string[] | null {
	if (!Array.isArray(value) || value.length === 0) return null;
	const strings: string[] = [];
	for (const entry of value) {
		if (typeof entry !== "string") return null;
		strings.push(entry);
	}
	return strings;
}

/**
 * Inspects a task `inputRequest.schema` and maps it to form descriptors (P-IN-10).
 */
export function parseTaskInputSchema(
	inputKind: "approval" | "elicitation" | "input",
	schema: Record<string, unknown> | undefined,
): ParsedTaskSchema {
	if (schema === undefined) {
		return { mode: "raw", format: inputKind === "elicitation" ? "json-object" : "text" };
	}

	const type = schema.type;
	const rawProps = schema.properties;

	if (type === "object" || isRecord(rawProps)) {
		if (!isRecord(rawProps) || Object.keys(rawProps).length === 0) {
			if (inputKind === "elicitation") return { mode: "empty-object" };
			return { mode: "raw", format: "text" };
		}
		const requiredSet = new Set(
			Array.isArray(schema.required)
				? schema.required.filter((entry): entry is string => typeof entry === "string")
				: [],
		);
		const properties: ParsedSchemaProperty[] = Object.entries(rawProps).map(([name, raw]) => {
			const def = isRecord(raw) ? raw : {};
			const label = typeof def.title === "string" && def.title.trim().length > 0 ? def.title : name;
			const description =
				typeof def.description === "string" && def.description.trim().length > 0
					? def.description
					: undefined;
			const required = requiredSet.has(name);
			const propType = def.type;
			const enumValues = readStringEnum(def.enum);

			if (enumValues !== null && (propType === "string" || propType === undefined)) {
				return {
					name,
					label,
					required,
					enumValues,
					kind: enumValues.length <= 5 ? "string-enum-radio" : "string-enum-select",
					...(description === undefined ? {} : { description }),
				};
			}
			if (propType === "string") {
				return {
					name,
					label,
					required,
					kind: "string",
					...(description === undefined ? {} : { description }),
				};
			}
			if (propType === "boolean") {
				return {
					name,
					label,
					required,
					kind: "boolean",
					...(description === undefined ? {} : { description }),
				};
			}
			if (propType === "number" || propType === "integer") {
				return {
					name,
					label,
					required,
					kind: "number",
					integer: propType === "integer",
					...(typeof def.minimum === "number" ? { min: def.minimum } : {}),
					...(typeof def.maximum === "number" ? { max: def.maximum } : {}),
					...(description === undefined ? {} : { description }),
				};
			}
			if (propType === "array" && isRecord(def.items)) {
				const itemEnum = readStringEnum(def.items.enum);
				if (itemEnum !== null) {
					return {
						name,
						label,
						required,
						enumValues: itemEnum,
						kind: "array-enum",
						...(description === undefined ? {} : { description }),
					};
				}
			}
			return {
				name,
				label,
				required,
				kind: "json",
				...(description === undefined ? {} : { description }),
			};
		});
		return { mode: "object", properties };
	}

	return { mode: "raw", format: inputKind === "elicitation" ? "json-object" : "text" };
}

export type TaskSchemaValues = Record<string, unknown>;

export function createInitialSchemaValues(parsed: ParsedTaskSchema): TaskSchemaValues {
	if (parsed.mode !== "object") return {};
	const initial: TaskSchemaValues = {};
	for (const prop of parsed.properties) {
		if (prop.kind === "boolean") initial[prop.name] = false;
		else if (prop.kind === "array-enum") initial[prop.name] = [];
		else if (prop.kind === "number") initial[prop.name] = Number.NaN;
		else initial[prop.name] = "";
	}
	return initial;
}

export function validateAndBuildTaskInput(
	parsed: ParsedTaskSchema,
	values: TaskSchemaValues,
	rawText: string,
	inputKind: "approval" | "elicitation" | "input",
):
	| { readonly ok: true; readonly input: unknown; readonly errors: Record<string, string> }
	| { readonly ok: false; readonly errors: Record<string, string>; readonly rawError?: string } {
	if (parsed.mode === "empty-object") {
		return { ok: true, input: {}, errors: {} };
	}

	if (parsed.mode === "raw") {
		const trimmed = rawText.trim();
		if (parsed.format === "json-object") {
			if (trimmed.length === 0) return { ok: true, input: {}, errors: {} };
			try {
				const parsedJson: unknown = JSON.parse(trimmed);
				if (!isRecord(parsedJson)) {
					return { ok: false, errors: {}, rawError: m.inbox_schema_invalid_json_object() };
				}
				return { ok: true, input: parsedJson, errors: {} };
			} catch {
				return { ok: false, errors: {}, rawError: m.inbox_schema_invalid_json_object() };
			}
		}
		if (trimmed.length === 0) {
			return { ok: false, errors: {}, rawError: m.inbox_schema_field_required() };
		}
		return {
			ok: true,
			input: inputKind === "elicitation" ? { value: trimmed } : trimmed,
			errors: {},
		};
	}

	const errors: Record<string, string> = {};
	const payload: Record<string, unknown> = {};

	for (const prop of parsed.properties) {
		const raw = values[prop.name];
		switch (prop.kind) {
			case "string":
			case "string-enum-radio":
			case "string-enum-select": {
				const text = typeof raw === "string" ? raw.trim() : "";
				if (text.length === 0) {
					if (prop.required) errors[prop.name] = m.inbox_schema_field_required();
				} else {
					payload[prop.name] = text;
				}
				break;
			}
			case "boolean": {
				payload[prop.name] = raw === true;
				break;
			}
			case "number": {
				const num = typeof raw === "number" ? raw : Number.NaN;
				if (Number.isNaN(num)) {
					if (prop.required) errors[prop.name] = m.inbox_schema_field_required();
				} else if (!Number.isFinite(num) || (prop.integer && !Number.isInteger(num))) {
					errors[prop.name] = m.inbox_schema_invalid_number();
				} else if (
					prop.min !== undefined &&
					prop.max !== undefined &&
					(num < prop.min || num > prop.max)
				) {
					errors[prop.name] = m.inbox_schema_number_range({ min: prop.min, max: prop.max });
				} else if (prop.min !== undefined && num < prop.min) {
					errors[prop.name] = m.inbox_schema_number_min({ min: prop.min });
				} else if (prop.max !== undefined && num > prop.max) {
					errors[prop.name] = m.inbox_schema_number_max({ max: prop.max });
				} else {
					payload[prop.name] = num;
				}
				break;
			}
			case "array-enum": {
				const selected = Array.isArray(raw)
					? raw.filter((entry): entry is string => typeof entry === "string")
					: [];
				if (selected.length === 0) {
					if (prop.required) errors[prop.name] = m.inbox_schema_field_required();
				} else {
					payload[prop.name] = selected;
				}
				break;
			}
			case "json": {
				const text = typeof raw === "string" ? raw.trim() : "";
				if (text.length === 0) {
					if (prop.required) errors[prop.name] = m.inbox_schema_field_required();
				} else {
					try {
						payload[prop.name] = JSON.parse(text);
					} catch {
						errors[prop.name] = m.inbox_schema_invalid_json();
					}
				}
				break;
			}
		}
	}

	if (Object.keys(errors).length > 0) {
		return { ok: false, errors };
	}
	return { ok: true, input: payload, errors: {} };
}
