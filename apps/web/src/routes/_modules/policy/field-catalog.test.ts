import { describe, expect, mock, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { conversationPolicySchema, defaultConversationPolicy } from "@tsukaima/contracts";

const enMessages = JSON.parse(
	readFileSync(resolve(import.meta.dir, "../../../../messages/en.json"), "utf8"),
) as Record<string, string>;
const zhMessages = JSON.parse(
	readFileSync(resolve(import.meta.dir, "../../../../messages/zh-cn.json"), "utf8"),
) as Record<string, string>;
const chatsEnMessages = JSON.parse(
	readFileSync(resolve(import.meta.dir, "../../../../messages/chats/en.json"), "utf8"),
) as Record<string, string>;
const chatsZhMessages = JSON.parse(
	readFileSync(resolve(import.meta.dir, "../../../../messages/chats/zh-cn.json"), "utf8"),
) as Record<string, string>;

const settingsEnMessages = JSON.parse(
	readFileSync(resolve(import.meta.dir, "../../../../messages/settings/en.json"), "utf8"),
) as Record<string, string>;
const settingsZhMessages = JSON.parse(
	readFileSync(resolve(import.meta.dir, "../../../../messages/settings/zh-cn.json"), "utf8"),
) as Record<string, string>;

const ALL_EN = { ...enMessages, ...chatsEnMessages, ...settingsEnMessages };
const ALL_ZH = { ...zhMessages, ...chatsZhMessages, ...settingsZhMessages };

mock.module("@/paraglide/messages", () => ({
	m: new Proxy(
		{},
		{
			get: (_target, key) => () => (typeof key === "string" ? (ALL_EN[key] ?? key) : String(key)),
		},
	),
}));

const {
	HIDDEN_POLICY_KEYS,
	PACE_PRESETS,
	POLICY_FIELD_CATALOG,
	detectPacePreset,
	getPolicyPath,
	setPolicyPath,
} = await import("./field-catalog");

function collectSchemaKeys(schema: unknown, prefix = ""): string[] {
	const target = schema as {
		shape?: Record<string, unknown>;
		unwrap?: () => unknown;
	};
	if (typeof target?.unwrap === "function") {
		return collectSchemaKeys(target.unwrap(), prefix);
	}
	const shape = target?.shape;
	if (!shape) return [];
	const keys: string[] = [];
	for (const [key, child] of Object.entries(shape)) {
		const path = prefix ? `${prefix}.${key}` : key;
		// Compound rows represented as a single catalog entry or hidden key.
		if (path === "model" || path === "pacing.quietHours") {
			keys.push(path);
			continue;
		}
		const nested = collectSchemaKeys(child, path);
		if (nested.length > 0) keys.push(...nested);
		else keys.push(path);
	}
	return keys;
}

describe("policy field catalog (P-SE-17)", () => {
	test("partitions every conversationPolicySchema key exactly once between catalog and hidden keys", () => {
		const schemaKeys = new Set(collectSchemaKeys(conversationPolicySchema));
		const catalogKeys = POLICY_FIELD_CATALOG.map((field) => field.key);
		const catalogSet = new Set(catalogKeys);
		const hiddenSet = new Set<string>(HIDDEN_POLICY_KEYS);

		// No duplicates inside the catalog.
		expect(catalogKeys.length).toBe(catalogSet.size);

		// No overlap between catalog and hidden keys.
		for (const key of hiddenSet) {
			expect(catalogSet.has(key), `hidden key ${key} must not appear in catalog`).toBe(false);
		}

		// Every schema key is either in catalog or hidden.
		const missing = [...schemaKeys].filter((key) => !catalogSet.has(key) && !hiddenSet.has(key));
		expect(missing).toEqual([]);

		// Every catalog key exists on the schema.
		const extra = [...catalogSet].filter((key) => !schemaKeys.has(key));
		expect(extra).toEqual([]);
	});

	test("PACE_PRESETS match spec values and round-trip through detectPacePreset", () => {
		expect(PACE_PRESETS.fast).toEqual({
			burstSettleMs: 600,
			burstMaxWaitMs: 3_000,
			replyDelayEnabled: false,
		});
		expect(PACE_PRESETS.natural).toEqual({
			burstSettleMs: 1_200,
			burstMaxWaitMs: 5_000,
			replyDelayEnabled: false,
		});
		expect(PACE_PRESETS.measured).toEqual({
			burstSettleMs: 3_000,
			burstMaxWaitMs: 10_000,
			replyDelayEnabled: true,
			replyDelayMaxMs: 2_000,
		});

		const base = structuredClone(defaultConversationPolicy);
		expect(detectPacePreset({ ...base, pacing: { ...base.pacing, ...PACE_PRESETS.fast } })).toBe(
			"fast",
		);
		expect(detectPacePreset({ ...base, pacing: { ...base.pacing, ...PACE_PRESETS.natural } })).toBe(
			"natural",
		);
		expect(
			detectPacePreset({ ...base, pacing: { ...base.pacing, ...PACE_PRESETS.measured } }),
		).toBe("measured");
		expect(
			detectPacePreset({ ...base, pacing: { ...base.pacing, burstSettleMs: 1_500 } }),
		).toBeNull();
	});

	test("getPolicyPath and setPolicyPath round-trip nested and optional values", () => {
		const base = structuredClone(defaultConversationPolicy);
		const updated = setPolicyPath(base, "trigger.allowlist", ["peer-1"]);
		expect(getPolicyPath(updated, "trigger.allowlist")).toEqual(["peer-1"]);
		expect(getPolicyPath(base, "trigger.allowlist")).toEqual([]);

		const withTemp = setPolicyPath(base, "generation.temperature", 0.7);
		expect(getPolicyPath(withTemp, "generation.temperature")).toBe(0.7);
		const clearedTemp = setPolicyPath(withTemp, "generation.temperature", undefined);
		expect(getPolicyPath(clearedTemp, "generation.temperature")).toBeUndefined();
	});

	test("no duration field names a unit in its label or hint, in en or zh-cn (P-SE-54)", () => {
		const unitPattern =
			/毫秒|（秒）|（分钟）|（小时）|\(ms\)|\(s\)|\(sec\)|\(min\)|\(minutes\)|\(hours\)|\bms\b|millisecond/iu;
		const scaledFields = POLICY_FIELD_CATALOG.filter((field) => field.displayScale === 1 / 1000);
		expect(scaledFields.length).toBeGreaterThanOrEqual(14);
		for (const field of scaledFields) {
			// Displayed seconds convert back to exact milliseconds stored in the contract.
			expect(Math.round(1.5 / field.displayScale!)).toBe(1500);
		}
		const durationFields = POLICY_FIELD_CATALOG.filter(
			(field) => field.displayScale !== undefined || /(?:Ms|Minutes|Hours)$/u.test(field.key),
		);
		for (const field of durationFields) {
			for (const text of [field.label(), field.hint?.()]) {
				if (text === undefined) continue;
				expect(text, `en copy for ${field.key}`).not.toMatch(unitPattern);
				const key = Object.entries(ALL_EN).find(([, value]) => value === text)?.[0];
				expect(key, `catalog key for ${field.key}`).toBeDefined();
				expect(ALL_ZH[key!], `zh copy for ${field.key}`).not.toMatch(unitPattern);
			}
		}
		for (const [key, value] of [...Object.entries(ALL_EN), ...Object.entries(ALL_ZH)]) {
			if (key.startsWith("policy_")) expect(value, key).not.toMatch(/毫秒|\(ms\)|millisecond/iu);
		}
	});
});
