import { describe, expect, test } from "bun:test";
import {
	type ConversationPolicy,
	conversationPolicyPatchSchema,
	conversationPolicySchema,
	defaultConversationPolicy,
} from "@tsukaima/contracts";
import {
	formatListDraft,
	hasInvalidPolicyDraft,
	isPolicyNumberValid,
	parseAllowedTools,
	parseOptionalNumber,
	parseRequiredNumber,
	parseStopSequences,
	resetPolicySection,
} from "./policy-draft";
import { toPolicyPatch } from "./policy-patch";

const draft = (): ConversationPolicy =>
	structuredClone(conversationPolicySchema.parse(defaultConversationPolicy));

describe("toPolicyPatch nullable clears", () => {
	test("cleared nullable overrides serialize as explicit null", () => {
		const policy = draft();
		delete policy.pacing.allowedTools;
		delete policy.sidechat.model;
		delete policy.generation.temperature;
		delete policy.generation.topP;
		delete policy.generation.stop;
		delete policy.gate.model;
		const patch = toPolicyPatch(policy);
		expect(patch.pacing?.allowedTools).toBeNull();
		expect(patch.sidechat?.model).toBeNull();
		expect(patch.generation?.temperature).toBeNull();
		expect(patch.generation?.topP).toBeNull();
		expect(patch.generation?.stop).toBeNull();
		expect(patch.gate?.model).toBeNull();
		// The wire schema accepts the explicit clears, so mergeConversationPolicy can remove them.
		expect(conversationPolicyPatchSchema.parse(patch)).toMatchObject({
			gate: { model: null },
			generation: { stop: null, temperature: null, topP: null },
			pacing: { allowedTools: null },
			sidechat: { model: null },
		});
		expect(Object.values(patch.generation ?? {}).every((value) => value !== undefined)).toBe(true);
	});

	test("populated overrides are preserved verbatim", () => {
		const policy = draft();
		policy.pacing.allowedTools = ["memory.recall"];
		policy.sidechat.model = "synthetic-model";
		policy.generation.temperature = 0.7;
		policy.generation.topP = 0.9;
		policy.generation.stop = ["</synthetic>"];
		policy.gate.model = "synthetic-gate-model";
		const patch = toPolicyPatch(policy);
		expect(patch.pacing?.allowedTools).toEqual(["memory.recall"]);
		expect(patch.sidechat?.model).toBe("synthetic-model");
		expect(patch.generation?.temperature).toBe(0.7);
		expect(patch.generation?.topP).toBe(0.9);
		expect(patch.generation?.stop).toEqual(["</synthetic>"]);
		expect(patch.gate?.model).toBe("synthetic-gate-model");
	});
});

describe("toPolicyPatch outbound emoji policy", () => {
	test("forbid emoji policy serializes into the pacing patch", () => {
		const policy = draft();
		policy.pacing.emojiPolicy = "forbid";
		const patch = toPolicyPatch(policy);
		expect(patch.pacing?.emojiPolicy).toBe("forbid");
		expect(conversationPolicyPatchSchema.parse(patch).pacing?.emojiPolicy).toBe("forbid");
	});

	test("allow emoji policy serializes into the pacing patch", () => {
		const policy = draft();
		policy.pacing.emojiPolicy = "allow";
		const patch = toPolicyPatch(policy);
		expect(patch.pacing?.emojiPolicy).toBe("allow");
		expect(conversationPolicyPatchSchema.parse(patch).pacing?.emojiPolicy).toBe("allow");
	});
});

describe("policy draft list parsing", () => {
	test("parseAllowedTools splits commas and newlines and returns undefined when empty", () => {
		expect(parseAllowedTools("memory.recall, web.search\n file.read , ")).toEqual([
			"memory.recall",
			"web.search",
			"file.read",
		]);
		expect(parseAllowedTools(" , \n ")).toBeUndefined();
	});

	test("parseStopSequences splits newlines, preserves commas, trims, and caps at 4", () => {
		expect(parseStopSequences("END, NOW\nSTOP\nTHREE\nFOUR\nFIVE")).toEqual([
			"END, NOW",
			"STOP",
			"THREE",
			"FOUR",
		]);
		expect(parseStopSequences("\n  \n")).toBeUndefined();
	});

	test("formatListDraft joins values cleanly and defaults undefined to empty string", () => {
		expect(formatListDraft(undefined, "\n")).toBe("");
		expect(formatListDraft(["a", "b"], ", ")).toBe("a, b");
		expect(formatListDraft(["a", "b"], "\n")).toBe("a\nb");
	});
});

describe("policy draft number parsing and validation", () => {
	test("parseRequiredNumber yields NaN on blank input instead of 0", () => {
		expect(Number.isNaN(parseRequiredNumber(""))).toBe(true);
		expect(Number.isNaN(parseRequiredNumber("   "))).toBe(true);
		expect(parseRequiredNumber("42")).toBe(42);
		expect(parseRequiredNumber("0")).toBe(0);
	});

	test("parseOptionalNumber yields undefined on blank and NaN on invalid text", () => {
		expect(parseOptionalNumber("")).toBeUndefined();
		expect(parseOptionalNumber("  ")).toBeUndefined();
		expect(parseOptionalNumber("0.7")).toBe(0.7);
		expect(Number.isNaN(parseOptionalNumber("abc"))).toBe(true);
	});

	test("isPolicyNumberValid rejects NaN and out-of-range values", () => {
		expect(isPolicyNumberValid(Number.NaN, { min: 0 })).toBe(false);
		expect(isPolicyNumberValid(0, { min: 1 })).toBe(false);
		expect(isPolicyNumberValid(24, { max: 23, min: 0 })).toBe(false);
		expect(isPolicyNumberValid(10, { max: 23, min: 0 })).toBe(true);
	});

	test("hasInvalidPolicyDraft catches cleared required and invalid optional numbers", () => {
		const valid = draft();
		expect(hasInvalidPolicyDraft(valid)).toBe(false);

		const clearedRequired = draft();
		clearedRequired.pacing.burstSettleMs = Number.NaN;
		expect(hasInvalidPolicyDraft(clearedRequired)).toBe(true);

		const invalidOptional = draft();
		invalidOptional.generation.temperature = Number.NaN;
		expect(hasInvalidPolicyDraft(invalidOptional)).toBe(true);

		const unsetOptional = draft();
		delete unsetOptional.generation.temperature;
		expect(hasInvalidPolicyDraft(unsetOptional)).toBe(false);
	});
});

describe("resetPolicySection", () => {
	test("resetting pacing preserves workspace delegation and sandbox flags", () => {
		const current = draft();
		current.workspaceDelegationEnabled = true;
		current.sandboxWorkspaceEnabled = false;
		current.pacing.burstSettleMs = 9999;
		current.pacing.allowedTools = ["custom.tool"];

		const next = resetPolicySection(current, "pacing");
		expect(next.pacing).toEqual(defaultConversationPolicy.pacing);
		expect(next.workspaceDelegationEnabled).toBe(true);
		expect(next.sandboxWorkspaceEnabled).toBe(false);
	});
});
