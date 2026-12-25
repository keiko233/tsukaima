import { describe, expect, test } from "bun:test";
import {
	HandRaiseQueue,
	PrecogUiExperiencePool,
	computeSymbolicLayoutDice,
	resolveVoiceBargeInRecovery,
	type SymbolicUiElement,
} from "./barge-in-and-precog-ui.ts";

describe("Jarvis barge-in/hand-raise & PrecogUI layout experience pool", () => {
	test("selects replay, resume, or discard based on Jarvis interruption duration thresholds", () => {
		const full = "First sentence completed. Second sentence was interrupted.";
		expect(
			resolveVoiceBargeInRecovery({
				fullUtterance: full,
				interruptionDurationMs: 1_200,
				spokenCharOffset: 25,
			}),
		).toEqual({ fullUtterance: full, kind: "replay_full" });

		expect(
			resolveVoiceBargeInRecovery({
				fullUtterance: full,
				interruptionDurationMs: 3_500,
				spokenCharOffset: 25,
			}),
		).toEqual({
			kind: "resume_sentence",
			remainingText: "Second sentence was interrupted.",
		});

		expect(
			resolveVoiceBargeInRecovery({
				fullUtterance: full,
				interruptionDurationMs: 6_200,
				spokenCharOffset: 25,
			}),
		).toEqual({ kind: "discard" });
	});

	test("expires hand-raise tickets after 60s TTL and supports acknowledgement", () => {
		const queue = new HandRaiseQueue(60_000);
		queue.raise("group_01", "t1", "Correction on build command", 1_000);
		expect(queue.listActive("group_01", 30_000)).toHaveLength(1);
		expect(queue.listActive("group_01", 62_000)).toHaveLength(0);

		queue.raise("group_01", "t2", "Follow-up link", 70_000);
		const ack = queue.acknowledge("t2", 75_000);
		expect(ack?.summary).toBe("Follow-up link");
		expect(queue.listActive("group_01", 75_000)).toHaveLength(0);
	});

	test("matches symbolic UI layouts via IoU Dice and suppresses taboo actions", () => {
		const layoutA: readonly SymbolicUiElement[] = [
			{ bbox: [0, 0, 100, 50], type: "button" },
			{ bbox: [10, 60, 200, 120], type: "dialog" },
		];
		const layoutB: readonly SymbolicUiElement[] = [
			{ bbox: [2, 2, 102, 52], type: "button" },
			{ bbox: [10, 60, 200, 120], type: "dialog" },
		];
		expect(computeSymbolicLayoutDice(layoutA, layoutB)).toBe(1);

		const pool = new PrecogUiExperiencePool();
		pool.record({
			actionKey: "click:dismiss_popup",
			appVersion: "2.1.0",
			id: "exp_1",
			kind: "anomaly_remedy",
			layout: layoutB,
			recordedAtMs: 10_000,
			remedyNote: "Dismiss modal overlay before clicking primary CTA",
		});

		expect(pool.match(layoutA, { appVersion: "2.1.0", nowMs: 11_000 })).toHaveLength(1);
		pool.markTaboo("click:dismiss_popup", 10_000, 11_000);
		expect(pool.match(layoutA, { appVersion: "2.1.0", nowMs: 15_000 })).toHaveLength(0);
		expect(pool.match(layoutA, { appVersion: "2.1.0", nowMs: 25_000 })).toHaveLength(1);
	});
});
