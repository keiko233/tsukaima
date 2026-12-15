import { isPlainObject } from "es-toolkit";

export type JsonSchemaNode = {
	readonly anyOf?: readonly JsonSchemaNode[];
	readonly default?: unknown;
	readonly description?: string;
	readonly descriptionKey?: string;
	readonly enum?: readonly string[];
	readonly enumLabels?: Record<string, string>;
	readonly items?: JsonSchemaNode;
	readonly oneOf?: readonly JsonSchemaNode[];
	readonly properties?: Record<string, JsonSchemaNode>;
	readonly title?: string;
	readonly titleKey?: string;
	readonly type?: string;
};

export type ConfigControl =
	| {
			/** Options exposed by the `anyOf` object branch, editable while the switch is on. */
			readonly detail?: Record<string, JsonSchemaNode>;
			readonly fallback: boolean;
			readonly kind: "boolean";
	  }
	| {
			readonly kind: "enum";
			readonly labels?: Record<string, string>;
			readonly options: readonly string[];
	  }
	| { readonly kind: "number" }
	| { readonly kind: "string" }
	| { readonly kind: "stringArray" }
	| { readonly kind: "object"; readonly properties: Record<string, JsonSchemaNode> }
	| { readonly kind: "unsupported" };

export function schemaProperties(
	schema: Record<string, unknown> | undefined,
): Record<string, JsonSchemaNode> {
	const value = schema?.properties;
	return isPlainObject(value) ? (value as Record<string, JsonSchemaNode>) : {};
}

export function controlFor(field: JsonSchemaNode): ConfigControl {
	if (field.enum !== undefined && field.enum.length > 0) {
		return {
			kind: "enum",
			options: field.enum,
			...(field.enumLabels === undefined ? {} : { labels: field.enumLabels }),
		};
	}
	if (field.type === "boolean") return { fallback: field.default === true, kind: "boolean" };
	if (field.type === "array") {
		const items = field.items;
		if (items === undefined || items.type === undefined || items.type === "string") {
			return { kind: "stringArray" };
		}
		return { kind: "unsupported" };
	}
	if (field.type === "object") {
		const nested = field.properties;
		if (nested === undefined || Object.keys(nested).length === 0) return { kind: "unsupported" };
		return { kind: "object", properties: nested };
	}
	if (field.type === "number" || field.type === "integer") return { kind: "number" };
	if (field.type === "string") return { kind: "string" };
	// `anyOf`/`oneOf` boolean-or-object shapes (for example "on by default, tune later").
	const branches = field.anyOf ?? field.oneOf;
	if (branches !== undefined) {
		const booleanBranch = branches.find((branch) => branch.type === "boolean");
		if (booleanBranch !== undefined) {
			const objectBranch = branches.find(
				(branch) => branch.type === "object" && branch.properties !== undefined,
			);
			return {
				...(objectBranch?.properties === undefined ? {} : { detail: objectBranch.properties }),
				fallback: field.default === true || booleanBranch.default === true,
				kind: "boolean",
			};
		}
	}
	return { kind: "unsupported" };
}

/** Turns one draft string into the JSON value the settings API expects. */
export function parseDraft(next: string, control: ConfigControl): unknown {
	const trimmed = next.trim();
	switch (control.kind) {
		case "boolean":
			return next === "true";
		case "number": {
			if (trimmed.length === 0) return undefined;
			const parsed = Number(trimmed);
			return Number.isFinite(parsed) ? parsed : undefined;
		}
		case "stringArray": {
			const values = next
				.split(",")
				.map((part) => part.trim())
				.filter((part) => part.length > 0);
			return values.length === 0 ? undefined : values;
		}
		default:
			return trimmed.length === 0 ? undefined : next;
	}
}
