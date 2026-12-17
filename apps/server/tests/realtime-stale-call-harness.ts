import type {
	CandidateElement,
	ClientCallFenceHint,
	DualFenceToken,
	GoalStatus,
	OutputCoordinateFrame,
} from "@tsukaima/contracts";
import { FrameFenceRing, type FrameFenceEntry } from "../src/services/realtime/frame-fence-ring.ts";
import type {
	RealtimeGateActionStep,
	RealtimeGoalControlAction,
	RealtimeLiveFence,
	StaleCallGateInput,
	StaleCallGatePorts,
	StaleDeviceActInput,
} from "../src/services/realtime/stale-call-gate.ts";
import { TargetExecutionLeaseManager } from "../src/services/realtime/target-execution-lease.ts";

export const START_MS = 30_000_000;
export const TARGET_ID = "linux:demo:a";
export const SESSION_ID = "rtc_session_demo";

export const DUAL_FENCE: DualFenceToken = {
	agentBootNonce: "0123456789abcdef",
	devicePreemptSeq: 1,
	runnerRunEpoch: 4,
	topologyVersion: 2,
};

export const OUTPUT_FRAME: OutputCoordinateFrame = {
	logicalInjectSize: { height: 720, width: 1_280 },
	outputId: "output-1",
	physicalCaptureSize: { height: 1_080, width: 1_920 },
	scaleMilli: 1_000,
	topologyVersion: 2,
	transformRot: 0,
};

export function candidate(overrides: Partial<CandidateElement> = {}): CandidateElement {
	return {
		bbox10k: [100, 200, 300, 400],
		id: "e001",
		label: "Synthetic Button",
		outputId: "output-1",
		patchDhash64: "fedcba9876543210",
		role: "button",
		source: "atspi",
		suspectRiskTags: [],
		...overrides,
	};
}

export function frame(overrides: Partial<FrameFenceEntry> = {}): FrameFenceEntry {
	return {
		activeAppId: "demo.app",
		capturedAtMs: START_MS,
		dualFence: DUAL_FENCE,
		focusWindowHash: "abcdef0123456789",
		frameSeq: 1,
		outputFrame: OUTPUT_FRAME,
		resolvedCandidates: [candidate()],
		...overrides,
	};
}

export function liveFence(overrides: Partial<RealtimeLiveFence> = {}): RealtimeLiveFence {
	return {
		activeAppId: "demo.app",
		activeAppTitle: "Demo App",
		blockedAppPatterns: ["1password"],
		dualFence: DUAL_FENCE,
		focusWindowHash: "abcdef0123456789",
		isSensitiveWindow: false,
		...overrides,
	};
}

export function fenceHint(overrides: Partial<ClientCallFenceHint> = {}): ClientCallFenceHint {
	return {
		callId: "call_1",
		clientBargeInDetected: false,
		clientSpeechEpochAtCall: 1,
		clientSpeechEpochNow: 1,
		...overrides,
	};
}

export function createFixture(options?: {
	readonly frame?: FrameFenceEntry;
	readonly goalStatuses?: readonly GoalStatus[];
	readonly live?: RealtimeLiveFence | undefined;
}) {
	const clock = { current: START_MS };
	const ring = new FrameFenceRing({ now: () => clock.current });
	ring.store(options?.frame ?? frame());
	const leaseManager = new TargetExecutionLeaseManager({ now: () => clock.current });
	let goalStatuses: readonly GoalStatus[] = options?.goalStatuses ?? [];
	let live: RealtimeLiveFence | undefined = "live" in (options ?? {}) ? options?.live : liveFence();
	let maxSeenSpeechEpoch = 0;
	const speechEpochCalls: Array<{ readonly epoch: number; readonly sessionId: string }> = [];
	const ports: StaleCallGatePorts = {
		frameRing: ring,
		goalStatusesForTarget: () => goalStatuses,
		leaseManager,
		liveFenceReader: {
			observeClientSpeechEpoch(sessionId, clientSpeechEpochNow) {
				speechEpochCalls.push({ epoch: clientSpeechEpochNow, sessionId });
				maxSeenSpeechEpoch = Math.max(maxSeenSpeechEpoch, clientSpeechEpochNow);
				return maxSeenSpeechEpoch;
			},
			read: () => live,
		},
	};
	return {
		clock,
		leaseManager,
		ports,
		ring,
		speechEpochCalls,
		setGoalStatuses: (next: readonly GoalStatus[]) => {
			goalStatuses = next;
		},
		setLive: (next: RealtimeLiveFence | undefined) => {
			live = next;
		},
	};
}

export function pointClick(
	overrides: Partial<Extract<RealtimeGateActionStep, { kind: "pointer" }>> = {},
) {
	return {
		action: "click",
		kind: "pointer",
		targetRef: "#1",
		x: 250,
		y: 400,
		...overrides,
	} satisfies RealtimeGateActionStep;
}

export function deviceAct(overrides: Partial<StaleDeviceActInput> = {}): StaleDeviceActInput {
	return {
		fence: fenceHint(),
		referenceFrameSeq: 1,
		sessionId: SESSION_ID,
		steps: [pointClick()],
		targetId: TARGET_ID,
		toolName: "realtime_device_act",
		...overrides,
	};
}

export function goalControl(
	action: RealtimeGoalControlAction,
	overrides: Partial<Extract<StaleCallGateInput, { toolName: "realtime_goal_control" }>> = {},
): Extract<StaleCallGateInput, { toolName: "realtime_goal_control" }> {
	return {
		action,
		fence: fenceHint(),
		sessionId: SESSION_ID,
		targetId: TARGET_ID,
		toolName: "realtime_goal_control",
		...overrides,
	};
}
