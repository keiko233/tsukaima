import { describe, expect, test } from "bun:test";
import type { DuplexBehaviorPreset } from "@tsukaima/contracts";
import {
	buildDuplexSystemInstruction,
	type DuplexSystemInstructionInput,
} from "../src/services/realtime/duplex-prompt-harness.ts";

// Byte-exact behavior blocks copied straight from the Realtime Co-Pilot spec (§8, "Verbatim Duplex
// Presets"). These are intentionally independent copies so a drift in either the spec text or the
// implementation surfaces here. Note the U+2014 em dash inside the LOW interruption block.
const BC_LOW = `Model backchannel frequency: LOW.
- Do not emit mid-turn backchannels (e.g., "mm-hmm", "yeah", "right") while the user is speaking; remain completely silent until the user finishes their turn (unless explicitly asked to echo or confirm).`;

const BC_HIGH = `Model backchannel frequency: HIGH.
- Actively emit ultra-brief (1-3 words, <= 800ms), context-relevant verbal backchannels (e.g., "mm-hmm", "yeah", "got it", "oh nice") at natural clause boundaries while the user is speaking without spilling over into multi-word sentences or hijacking the floor.`;

const INT_LOW = `Model interruption frequency: LOW.
- Never interrupt the user mid-turn, finish their sentences, or chime in during pauses or stalls—even if they state a factual error, planning contradiction, or safety hazard. Always wait until the user completely finishes their turn before responding (unless the user explicitly instructs you to interrupt or count down together).`;

const INT_HIGH = `Model interruption frequency: HIGH.
- Engage as an active, collaborative partner while the user is speaking: proactively chime in to flag factual, math, scheduling, or safety issues early, help finish a stalled word, offer brief encouragement, or join countdowns and unison phrases.`;

const MODELS = ["gemini-live-duplex-1", "gemini-live-1"] as const;

const BASE: DuplexSystemInstructionInput = {
	backchannelLevel: "omit",
	baseInstruction: "",
	greetFirst: false,
	interruptionLevel: "omit",
	modelId: "gemini-live-duplex-1",
	preset: "balanced",
};

function build(overrides: Partial<DuplexSystemInstructionInput> = {}): string {
	return buildDuplexSystemInstruction({ ...BASE, ...overrides });
}

const PRESET_CASES: ReadonlyArray<{ preset: DuplexBehaviorPreset; expected: string }> = [
	{ expected: "", preset: "balanced" },
	{ expected: `${BC_HIGH}\n\n${INT_LOW}`, preset: "warm_listener" },
	{ expected: `${BC_HIGH}\n\n${INT_HIGH}`, preset: "live_coach" },
	{ expected: `${BC_LOW}\n\n${INT_LOW}`, preset: "quiet_listener" },
];

describe("preset -> behavior blocks", () => {
	for (const modelId of MODELS) {
		for (const { preset, expected } of PRESET_CASES) {
			test(`${preset} on ${modelId}`, () => {
				// Explicit levels must be ignored for non-custom presets.
				const output = build({
					backchannelLevel: "high",
					interruptionLevel: "high",
					modelId,
					preset,
				});
				expect(output).toBe(expected);
			});
		}
	}

	test("custom on gemini-live-duplex-1 uses the explicit levels", () => {
		const output = build({
			backchannelLevel: "low",
			interruptionLevel: "high",
			preset: "custom",
		});
		expect(output).toBe(`${BC_LOW}\n\n${INT_HIGH}`);
	});

	test("custom on gemini-live-duplex-1 honours omit levels", () => {
		const output = build({
			backchannelLevel: "omit",
			interruptionLevel: "omit",
			preset: "custom",
		});
		expect(output).toBe("");
	});

	test("custom on gemini-live-1 produces no behavior blocks", () => {
		const output = build({
			backchannelLevel: "high",
			interruptionLevel: "high",
			modelId: "gemini-live-1",
			preset: "custom",
		});
		expect(output).toBe("");
	});

	test("custom on gemini-live-1 still keeps the persona and greet-first instruction", () => {
		const output = build({
			backchannelLevel: "high",
			baseInstruction: "You are Ada.",
			greetFirst: true,
			interruptionLevel: "high",
			modelId: "gemini-live-1",
			preset: "custom",
		});
		expect(output.startsWith("You are Ada.\n\n")).toBe(true);
		expect(output).toContain("Greet the user first");
		expect(output).not.toContain("Model backchannel frequency");
		expect(output).not.toContain("Model interruption frequency");
	});
});

describe("byte-exact block text", () => {
	test("each block renders verbatim", () => {
		expect(build({ preset: "quiet_listener" })).toContain(BC_LOW);
		expect(build({ preset: "live_coach" })).toContain(BC_HIGH);
		expect(build({ preset: "quiet_listener" })).toContain(INT_LOW);
		expect(build({ preset: "live_coach" })).toContain(INT_HIGH);
	});

	test("the LOW interruption block keeps the em dash", () => {
		expect(build({ preset: "quiet_listener" })).toContain("stalls\u2014even");
	});
});

describe("ordering and separators", () => {
	test("backchannel block precedes interruption block, separated by a blank line", () => {
		const output = build({ preset: "live_coach" });
		expect(output.split("\n\n")).toEqual([BC_HIGH, INT_HIGH]);
		expect(output.indexOf("Model backchannel frequency")).toBeLessThan(
			output.indexOf("Model interruption frequency"),
		);
	});

	test("base, greet, backchannel, interruption are joined by blank lines in order", () => {
		const output = build({
			baseInstruction: "You are Ada.",
			greetFirst: true,
			preset: "live_coach",
		});
		const parts = output.split("\n\n");
		expect(parts).toHaveLength(4);
		expect(parts[0]).toBe("You are Ada.");
		expect(parts[1]).toContain("Greet the user first");
		expect(parts[2]).toBe(BC_HIGH);
		expect(parts[3]).toBe(INT_HIGH);
	});
});

describe("persona sanitization", () => {
	test("drops sentences that forbid interruption or filler backchannels", () => {
		const output = build({
			baseInstruction:
				"You are a concise, calm assistant. Never interrupt the user mid-sentence. Avoid filler backchannels entirely.",
			preset: "live_coach",
		});
		expect(output.startsWith("You are a concise, calm assistant.\n\n")).toBe(true);
		expect(output).not.toContain("Never interrupt");
		expect(output).not.toContain("Avoid filler");
		expect(output).toContain(BC_HIGH);
	});

	test("removes only the conflicting sentence", () => {
		const output = build({
			baseInstruction: "You are calm. Do not chime in. You are precise.",
			preset: "balanced",
		});
		expect(output).toBe("You are calm. You are precise.");
	});

	test("keeps a conflict-free persona verbatim", () => {
		const persona = "You are Ada. You are warm and precise.";
		expect(build({ baseInstruction: persona, preset: "balanced" })).toBe(persona);
	});
});

describe("greetFirst", () => {
	test("adds a greet-first instruction before the behavior blocks", () => {
		const output = build({
			baseInstruction: "You are Ada.",
			greetFirst: true,
			preset: "live_coach",
		});
		expect(output.startsWith("You are Ada.\n\n")).toBe(true);
		const greetAt = output.indexOf("Greet the user first");
		expect(greetAt).toBeGreaterThan(-1);
		expect(greetAt).toBeLessThan(output.indexOf("Model backchannel frequency"));
	});

	test("omits the greet instruction when disabled", () => {
		const output = build({
			baseInstruction: "You are Ada.",
			greetFirst: false,
			preset: "live_coach",
		});
		expect(output).not.toContain("Greet the user first");
	});
});

describe("determinism", () => {
	test("same input yields identical output", () => {
		const input: DuplexSystemInstructionInput = {
			...BASE,
			baseInstruction: "You are Ada.",
			greetFirst: true,
			preset: "live_coach",
		};
		expect(buildDuplexSystemInstruction(input)).toBe(buildDuplexSystemInstruction(input));
	});

	test("property order does not affect the result", () => {
		const a: DuplexSystemInstructionInput = {
			...BASE,
			baseInstruction: "You are Ada.",
			greetFirst: true,
			preset: "live_coach",
		};
		const b: DuplexSystemInstructionInput = {
			greetFirst: true,
			interruptionLevel: "omit",
			modelId: "gemini-live-duplex-1",
			baseInstruction: "You are Ada.",
			backchannelLevel: "omit",
			preset: "live_coach",
		};
		expect(buildDuplexSystemInstruction(b)).toBe(buildDuplexSystemInstruction(a));
	});
});
