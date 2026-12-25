import { describe, expect, test } from "bun:test";
import {
	DEFAULT_SLOW_TASK_BUDGET_MS,
	DuplexFastSlowCoordinator,
	REDUNDANT_DELEGATION_PENALTY,
	classifyRealtimeInterruption,
	evaluateCommitJitDeviceGuard,
	type CommitJitObservationSnapshot,
} from "../src/services/realtime/duplex-fast-slow-coordinator.ts";

const uniformGrid = (): number[] => Array.from({ length: 16 }, () => 0.5);

const baseSnapshot = (
	overrides: Partial<CommitJitObservationSnapshot> = {},
): CommitJitObservationSnapshot => ({
	a11yDigest: "digest-1",
	appId: "app.editor",
	cols: 4,
	luminanceGrid: uniformGrid(),
	packageName: "dev.example.editor",
	rows: 4,
	targetBbox10k: [2_500, 2_500, 7_500, 7_500],
	targetElementId: "btn-save",
	windowId: "win-1",
	...overrides,
});

describe("backchannel-immune barge-in filter", () => {
	test("treats brief CJK and English acknowledgments as non-interrupting backchannels", () => {
		for (const sample of ["嗯", "哦", "好", "好的", "uh-huh", "mm-hmm", "yeah", "ok", "got it"]) {
			const res = classifyRealtimeInterruption({ durationMs: 420, text: sample });
			expect(res.kind).toBe("backchannel");
			expect(res.shouldCancelSlowTasks).toBe(false);
			expect(res.controlSymbol).toBe("<|wait|>");
		}
	});

	test("escalates directive corrections, urgent stop verbs, and sustained speech to genuine barge-in", () => {
		for (const sample of [
			"不对",
			"等等",
			"停",
			"暂停",
			"中止",
			"慢点",
			"不行",
			"wait",
			"stop",
			"cancel",
			"abort",
			"halt",
			"enough",
		]) {
			const res = classifyRealtimeInterruption({ durationMs: 300, text: sample });
			expect(res.kind).toBe("barge_in");
			expect(res.shouldCancelSlowTasks).toBe(true);
			expect(res.controlSymbol).toBe("<|listen|>");
		}

		const sustained = classifyRealtimeInterruption({ durationMs: 900, text: "yeah" });
		expect(sustained.kind).toBe("barge_in");
		expect(sustained.shouldCancelSlowTasks).toBe(true);
		expect(sustained.reason).toBe("sustained_speech");
	});
});

describe("DuplexFastSlowCoordinator", () => {
	test("preserves in-flight slow task across backchannels and cancels on real barge-in", () => {
		let now = 1_000;
		const coordinator = new DuplexFastSlowCoordinator({ chunkSizeTokens: 3, now: () => now });
		const task = coordinator.dispatchSlowTask({
			label: "lookup-weather",
			referenceFrameSeq: 12,
			sessionId: "sess-1",
			toolBacked: true,
		});
		expect(task.controlSymbol).toBe("<|delegate|>");
		expect(task.deadlineMs).toBe(1_000 + DEFAULT_SLOW_TASK_BUDGET_MS);

		const bc = coordinator.handleUserUtterance({
			durationMs: 350,
			sessionId: "sess-1",
			text: "mm-hmm",
		});
		expect(bc.kind).toBe("backchannel");
		expect(bc.cancelledTaskIds).toEqual([]);
		expect(task.abortController.signal.aborted).toBe(false);

		const chunk1 = coordinator.pushResultChunk({
			fence: task.fence,
			sessionId: "sess-1",
			taskId: task.taskId,
			tokens: ["a", "b", "c", "d", "e"],
		});
		expect(chunk1).toEqual({
			acceptedChunks: ["abc", "de"],
			ok: true,
			status: "running",
		});

		const barge = coordinator.handleUserUtterance({
			durationMs: 250,
			sessionId: "sess-1",
			text: "等等",
		});
		expect(barge.kind).toBe("barge_in");
		expect(barge.cancelledTaskIds).toEqual([task.taskId]);
		expect(task.abortController.signal.aborted).toBe(true);
		expect(barge.fence.turnFenceId).toBe(task.fence.turnFenceId + 1);

		const afterCancel = coordinator.pushResultChunk({
			fence: task.fence,
			sessionId: "sess-1",
			taskId: task.taskId,
			tokens: ["x"],
		});
		expect(afterCancel).toEqual({ ok: false, reason: "TASK_CANCELLED" });
	});

	test("enforces 4,500ms task budget, aborts running tasks on LRU eviction, and computes SALMONN-duo penalty", () => {
		let now = 5_000;
		const coordinator = new DuplexFastSlowCoordinator({
			maxSessions: 2,
			maxTasksPerSession: 2,
			now: () => now,
		});
		const t1 = coordinator.dispatchSlowTask({
			referenceFrameSeq: 1,
			sessionId: "sess-2",
			toolBacked: true,
		});
		const t2 = coordinator.dispatchSlowTask({
			referenceFrameSeq: 2,
			sessionId: "sess-2",
			toolBacked: false,
		});

		const metrics = coordinator.getDelegationMetrics("sess-2");
		expect(metrics.delegationCount).toBe(2);
		expect(metrics.effectiveToolDelegations).toBe(1);
		expect(metrics.redundantDelegations).toBe(1);
		expect(metrics.costPenalty).toBe(REDUNDANT_DELEGATION_PENALTY);
		expect(metrics.efficiencyScore).toBe(0.4);

		now += DEFAULT_SLOW_TASK_BUDGET_MS + 1;
		const expired = coordinator.pushResultChunk({
			fence: t1.fence,
			sessionId: "sess-2",
			taskId: t1.taskId,
			tokens: ["late"],
		});
		expect(expired).toEqual({ ok: false, reason: "TASK_BUDGET_EXCEEDED" });

		coordinator.dispatchSlowTask({
			referenceFrameSeq: 3,
			sessionId: "sess-3",
			toolBacked: true,
		});
		coordinator.dispatchSlowTask({
			referenceFrameSeq: 4,
			sessionId: "sess-4",
			toolBacked: true,
		});
		expect(t2.abortController.signal.aborted).toBe(true);
	});
});

describe("CommitJIT Dim-the-Chrome & Anti-TOCTOU verifier", () => {
	test("aborts terminally without autonomous retry on foreground transition or vanished live fields", () => {
		const decision = evaluateCommitJitDeviceGuard({
			live: baseSnapshot({ appId: "app.other", windowId: "win-2" }),
			observed: baseSnapshot(),
		});
		expect(decision.ok).toBe(false);
		if (!decision.ok) {
			expect(decision.level).toBe(1);
			expect(decision.code).toBe("TOCTOU_FOREGROUND_REBIND_ABORT");
			expect(decision.allowAutonomousRetry).toBe(false);
			expect(decision.receiptKind).toBe("VISUAL_ONLY");
		}

		const vanishedPkg = evaluateCommitJitDeviceGuard({
			live: baseSnapshot({ packageName: undefined }),
			observed: baseSnapshot(),
		});
		expect(vanishedPkg.ok).toBe(false);
		if (!vanishedPkg.ok) expect(vanishedPkg.code).toBe("TOCTOU_FOREGROUND_REBIND_ABORT");

		const vanishedTarget = evaluateCommitJitDeviceGuard({
			live: baseSnapshot({ targetElementId: undefined }),
			observed: baseSnapshot(),
		});
		expect(vanishedTarget.ok).toBe(false);
		if (!vanishedTarget.ok) expect(vanishedTarget.code).toBe("TARGET_PROVENANCE_MISMATCH");

		const vanishedA11y = evaluateCommitJitDeviceGuard({
			live: baseSnapshot({ a11yDigest: undefined }),
			observed: baseSnapshot(),
			requireA11yStability: true,
		});
		expect(vanishedA11y.ok).toBe(false);
		if (!vanishedA11y.ok) expect(vanishedA11y.code).toBe("VISUAL_ROI_DRIFT_ABORT");
	});

	test("suppresses outer chrome codec jitter while catching target ROI drift and malformed bboxes", () => {
		const jittered = uniformGrid();
		jittered[0] = 0.72;
		jittered[3] = 0.28;
		jittered[12] = 0.7;
		jittered[15] = 0.3;

		const okDecision = evaluateCommitJitDeviceGuard({
			live: baseSnapshot({ luminanceGrid: jittered }),
			observed: baseSnapshot(),
			stateReadbackVerified: true,
		});
		expect(okDecision.ok).toBe(true);
		expect(okDecision.level).toBe(2);
		expect(okDecision.receiptKind).toBe("STATE_READBACK_VERIFIED");
		expect(okDecision.visualDiff?.roiDelta).toBe(0);
		expect(okDecision.visualDiff?.weightedVisualDelta).toBeLessThan(
			okDecision.visualDiff?.chromeDelta ?? 1,
		);

		const roiDrifted = uniformGrid();
		roiDrifted[5] = 0.95;
		roiDrifted[6] = 0.95;
		roiDrifted[9] = 0.95;
		roiDrifted[10] = 0.95;

		const abortDecision = evaluateCommitJitDeviceGuard({
			live: baseSnapshot({ luminanceGrid: roiDrifted }),
			observed: baseSnapshot(),
		});
		expect(abortDecision.ok).toBe(false);
		if (!abortDecision.ok) {
			expect(abortDecision.code).toBe("VISUAL_ROI_DRIFT_ABORT");
			expect(abortDecision.allowAutonomousRetry).toBe(false);
			expect(abortDecision.receiptKind).toBe("VISUAL_ONLY");
			expect(abortDecision.visualDiff?.roiDelta).toBeGreaterThanOrEqual(0.4);
		}

		const invertedBbox = evaluateCommitJitDeviceGuard({
			live: baseSnapshot(),
			observed: baseSnapshot({ targetBbox10k: [8_000, 8_000, 2_000, 2_000] }),
		});
		expect(invertedBbox.ok).toBe(false);
		if (!invertedBbox.ok) expect(invertedBbox.code).toBe("VISUAL_ROI_DRIFT_ABORT");

		const smallCellDrift = uniformGrid();
		smallCellDrift[0] = 0.98;
		const tinyBtnAbort = evaluateCommitJitDeviceGuard({
			live: baseSnapshot({ luminanceGrid: smallCellDrift }),
			observed: baseSnapshot({ targetBbox10k: [50, 50, 200, 200] }),
		});
		expect(tinyBtnAbort.ok).toBe(false);
		if (!tinyBtnAbort.ok) expect(tinyBtnAbort.code).toBe("VISUAL_ROI_DRIFT_ABORT");
	});

	test("aborts when overlay/occlusion or target provenance mismatches", () => {
		const occluded = evaluateCommitJitDeviceGuard({
			live: baseSnapshot({ overlayPresent: true }),
			observed: baseSnapshot(),
		});
		expect(occluded.ok).toBe(false);
		if (!occluded.ok) expect(occluded.code).toBe("TARGET_OCCLUDED_OR_OVERLAY");

		const prov = evaluateCommitJitDeviceGuard({
			live: baseSnapshot({ targetElementId: "btn-delete" }),
			observed: baseSnapshot(),
		});
		expect(prov.ok).toBe(false);
		if (!prov.ok) expect(prov.code).toBe("TARGET_PROVENANCE_MISMATCH");
	});

	test("produces identical visualDiff across number[] and Uint8Array 0..255 luminance grids", () => {
		const obsArr = Array.from({ length: 16 }, () => 128);
		const liveArr = [...obsArr];
		liveArr[0] = 200;
		liveArr[5] = 140;
		const fromArray = evaluateCommitJitDeviceGuard({
			live: baseSnapshot({ luminanceGrid: liveArr }),
			observed: baseSnapshot({ luminanceGrid: obsArr }),
		});
		const fromUint8 = evaluateCommitJitDeviceGuard({
			live: baseSnapshot({ luminanceGrid: Uint8Array.from(liveArr) }),
			observed: baseSnapshot({ luminanceGrid: Uint8Array.from(obsArr) }),
		});
		expect(fromUint8).toEqual(fromArray);
	});
});
