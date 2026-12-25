import { describe, expect, test } from "bun:test";
import type { DeviceObservationResult } from "@tsukaima/contracts";
import { ActionReflector } from "../src/services/goals/action-reflector.ts";
import { evaluateHybridActionRoute } from "../src/services/goals/hybrid-action-policy.ts";
import {
	computeObservationFingerprint,
	maskDynamicUiTreeText,
} from "../src/services/goals/observation-fingerprint.ts";

function makeObs(compactTree: string, frameData = "same-frame"): DeviceObservationResult {
	return {
		activeApp: { packageName: "org.libreoffice.calc", title: "Budget.xlsx - LibreOffice Calc" },
		capturedAtMs: Date.now(),
		compactTree,
		frame: {
			base64Data: frameData,
			height: 720,
			mimeType: "image/jpeg",
			width: 1280,
		},
		resolution: { height: 720, width: 1280 },
		targetId: "desktop:linux-1",
	};
}

describe("Computer Use 2.0 hybrid routing, masked fingerprint, and reflector", () => {
	test("routes programmatic file/data tasks to exec_cli or hybrid_exec_then_gui_reload", () => {
		const cliDecision = evaluateHybridActionRoute({
			hasExecCapability: true,
			objective: "Parse sales.csv with python and export aggregated JSON",
		});
		expect(cliDecision.channel).toBe("exec_cli");

		const hybridDecision = evaluateHybridActionRoute({
			activeAppTitle: "Budget.xlsx - LibreOffice Calc",
			hasExecCapability: true,
			objective: "Filter and aggregate the CSV spreadsheet rows via python",
		});
		expect(hybridDecision.channel).toBe("hybrid_exec_then_gui_reload");
		expect(hybridDecision.guidanceLine).toContain("reload");

		const guiOnlyDecision = evaluateHybridActionRoute({
			hasExecCapability: false,
			objective: "Parse sales.csv with python",
		});
		expect(guiOnlyDecision.channel).toBe("gui_act");
	});

	test("masks dynamic clocks, battery percentages, and relative timestamps in UI tree fingerprints", () => {
		const masked = maskDynamicUiTreeText("09:41 AM 87% Inbox updated 5s ago fps:60");
		expect(masked).toBe("<TIME> <PCT> Inbox updated <REL_TIME> <METRIC>");

		const obs1 = makeObs("Status 09:41 87% btn#1 Save");
		const obs2 = makeObs("Status 09:42 86% btn#1 Save");
		expect(computeObservationFingerprint(obs1)).toBe(computeObservationFingerprint(obs2));

		const obs3 = makeObs("Status 09:42 86% btn#1 Saved!");
		expect(computeObservationFingerprint(obs1)).not.toBe(computeObservationFingerprint(obs3));
	});

	test("ActionReflector detects 2-cycle oscillation loops (A -> B -> A -> B)", () => {
		const reflector = new ActionReflector();
		const goalId = "goal-loop-1";
		expect(
			reflector.recordAndAssess({
				activeApp: "app.a",
				frameHash: "hash-A",
				goalId,
				stagnantCount: 0,
			}).classification,
		).toBe("progress");
		expect(
			reflector.recordAndAssess({
				activeApp: "app.a",
				frameHash: "hash-B",
				goalId,
				stagnantCount: 0,
			}).classification,
		).toBe("progress");
		expect(
			reflector.recordAndAssess({
				activeApp: "app.a",
				frameHash: "hash-A",
				goalId,
				stagnantCount: 0,
			}).classification,
		).toBe("progress");
		const fourth = reflector.recordAndAssess({
			activeApp: "app.a",
			frameHash: "hash-B",
			goalId,
			hasExecCapability: false,
			stagnantCount: 0,
		});
		expect(fourth.oscillationDetected).toBe(true);
		expect(fourth.classification).toBe("oscillation_loop");
		expect(fourth.action).toBe("backtrack_escape");
		expect(fourth.guidance).toContain("BACKTRACK_REFLECTOR");
	});
});
