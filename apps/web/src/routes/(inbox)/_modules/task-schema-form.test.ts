import { describe, expect, mock, test } from "bun:test";

mock.module("@/paraglide/messages", () => ({
	m: new Proxy(
		{},
		{
			get: (_target, prop) => () => String(prop),
		},
	),
}));

const { createInitialSchemaValues, parseTaskInputSchema, validateAndBuildTaskInput } =
	await import("./task-schema");

describe("task schema form (P-IN-09, P-IN-10)", () => {
	test("maps schema property shapes to controls", () => {
		const parsed = parseTaskInputSchema("elicitation", {
			properties: {
				confirm: { title: "Proceed?", type: "boolean" },
				count: { maximum: 10, minimum: 1, type: "integer" },
				longEnum: { enum: ["a", "b", "c", "d", "e", "f"], type: "string" },
				name: { description: "Your name", title: "Name", type: "string" },
				shortEnum: { enum: ["low", "medium", "high"], type: "string" },
				tags: { items: { enum: ["x", "y"] }, type: "array" },
			},
			required: ["name"],
			type: "object",
		});

		expect(parsed.mode).toBe("object");
		if (parsed.mode !== "object") return;
		const byName = new Map(parsed.properties.map((prop) => [prop.name, prop]));
		expect(byName.get("name")?.kind).toBe("string");
		expect(byName.get("name")?.required).toBe(true);
		expect(byName.get("shortEnum")?.kind).toBe("string-enum-radio");
		expect(byName.get("longEnum")?.kind).toBe("string-enum-select");
		expect(byName.get("confirm")?.kind).toBe("boolean");
		expect(byName.get("count")?.kind).toBe("number");
		expect(byName.get("count")?.integer).toBe(true);
		expect(byName.get("tags")?.kind).toBe("array-enum");
	});

	test("sends empty object for elicitation without fields (P-IN-09)", () => {
		const parsed = parseTaskInputSchema("elicitation", { properties: {}, type: "object" });
		expect(parsed.mode).toBe("empty-object");
		expect(validateAndBuildTaskInput(parsed, {}, "", "elicitation")).toEqual({
			errors: {},
			input: {},
			ok: true,
		});
	});

	test("requires valid JSON object for elicitation without schema (P-IN-09)", () => {
		const parsed = parseTaskInputSchema("elicitation", undefined);
		expect(parsed.mode).toBe("raw");
		expect(validateAndBuildTaskInput(parsed, {}, "", "elicitation")).toEqual({
			errors: {},
			input: {},
			ok: true,
		});
		expect(validateAndBuildTaskInput(parsed, {}, '"plain"', "elicitation").ok).toBe(false);
		expect(validateAndBuildTaskInput(parsed, {}, '{"ok":true}', "elicitation")).toEqual({
			errors: {},
			input: { ok: true },
			ok: true,
		});
	});

	test("blocks sending when required fields are empty or numbers are out of range", () => {
		const parsed = parseTaskInputSchema("elicitation", {
			properties: {
				count: { maximum: 5, minimum: 1, type: "integer" },
				name: { type: "string" },
			},
			required: ["name"],
			type: "object",
		});
		const initial = createInitialSchemaValues(parsed);
		const missing = validateAndBuildTaskInput(parsed, initial, "", "elicitation");
		expect(missing.ok).toBe(false);
		expect(missing.errors.name).toBeDefined();

		const outOfRange = validateAndBuildTaskInput(
			parsed,
			{ count: 9, name: "Synthetic" },
			"",
			"elicitation",
		);
		expect(outOfRange.ok).toBe(false);
		expect(outOfRange.errors.count).toBeDefined();

		const valid = validateAndBuildTaskInput(
			parsed,
			{ count: 3, name: "Synthetic" },
			"",
			"elicitation",
		);
		expect(valid).toEqual({
			errors: {},
			input: { count: 3, name: "Synthetic" },
			ok: true,
		});
	});
});
