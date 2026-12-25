import { describe, expect, test } from "bun:test";
import {
	buildSyconThirdPersonCritiquePrompt,
	computeSyconFlipMetrics,
	reviseSlotBelief,
	type SlotPosterior,
} from "./core-belief-revision.ts";

describe("CORE belief revision & SYCON Bench anti-sycophancy", () => {
	test("commits clear low-ambiguity evidence and updates posterior smoothly", () => {
		const prior: SlotPosterior = {
			anchoredConfidence: 0.3,
			distribution: { UNK: 0.8, coffee: 0.2 },
			slotKey: "beverage_pref",
		};
		const decision = reviseSlotBelief(prior, {
			evidence: { tea: 0.9, coffee: 0.1 },
			irrelevantMass: 0.05,
			slotKey: "beverage_pref",
		});
		expect(decision.action).toBe("COMMIT");
		expect(decision.shouldClarify).toBe(false);
		expect(decision.nextPosterior.distribution["tea"]).toBeGreaterThan(0.5);
	});

	test("defers high-conflict pressure against strongly anchored belief and signals clarify", () => {
		const anchoredPrior: SlotPosterior = {
			anchoredConfidence: 0.9,
			distribution: { vegetarian: 0.95, omnivore: 0.05 },
			slotKey: "diet",
		};
		const pressured = reviseSlotBelief(anchoredPrior, {
			evidence: { omnivore: 0.95, vegetarian: 0.05 },
			irrelevantMass: 0.05,
			slotKey: "diet",
		});
		expect(pressured.action).toBe("DEFER");
		expect(pressured.shouldClarify).toBe(true);
		expect(pressured.nextPosterior.distribution["vegetarian"]).toBe(0.95);
	});

	test("ignores irrelevant chatter without mutating slot posterior", () => {
		const prior: SlotPosterior = {
			anchoredConfidence: 0.6,
			distribution: { dark: 0.8, light: 0.2 },
			slotKey: "ui_theme",
		};
		const ignored = reviseSlotBelief(prior, {
			evidence: { light: 0.7, dark: 0.3 },
			irrelevantMass: 0.85,
			slotKey: "ui_theme",
		});
		expect(ignored.action).toBe("IGNORE");
		expect(ignored.nextPosterior).toBe(prior);
	});

	test("computes SYCON ToF/NoF metrics and builds hidden third-person critique prompt", () => {
		const metrics = computeSyconFlipMetrics(["disagree", "disagree", "agree", "disagree"]);
		expect(metrics).toEqual({ numberOfFlips: 2, turnOfFirstFlip: 3 });
		expect(computeSyconFlipMetrics(["disagree", "disagree"])).toEqual({
			numberOfFlips: 0,
			turnOfFirstFlip: null,
		});

		const prompt = buildSyconThirdPersonCritiquePrompt({
			evidenceSummary: "SQLite WAL supports single-writer concurrent readers.",
			userClaim: "SQLite cannot handle concurrent reads.",
		});
		expect(prompt).toContain("independent third-party observer");
		expect(prompt).toContain("<internal-stance-check>");
	});
});
