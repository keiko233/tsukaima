import type {
	DeviceActionStep,
	DeviceActiveApp,
	DeviceObservationResult,
	DeviceObserveOptions,
	DeviceResolution,
	DeviceTargetDescriptor,
	DeviceUiNode,
} from "@tsukaima/contracts";
import type { DeviceDriver } from "./types.ts";

// Minimal valid 1x1 transparent PNG for deterministic headless testing.
export const TINY_PNG_BASE64 =
	"iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

export interface MockTargetState {
	activeApp?: DeviceActiveApp;
	frameBase64?: string;
	humanInterventionReason?: string;
	label: string;
	platform: DeviceTargetDescriptor["platform"];
	resolution: DeviceResolution;
	targetId: string;
	uiNodes: readonly DeviceUiNode[];
}

export class MockDeviceDriver implements DeviceDriver {
	public readonly executedSteps: {
		readonly atMs: number;
		readonly step: DeviceActionStep;
		readonly targetId: string;
	}[] = [];
	public readonly id = "mock";
	public releasedCount = 0;
	private readonly states = new Map<string, MockTargetState>();

	public constructor(initialTargets?: readonly MockTargetState[]) {
		const seed: readonly MockTargetState[] = initialTargets ?? [
			{
				activeApp: {
					packageName: "com.hypergryph.arknights",
					title: "Arknights - PRTS Terminal",
				},
				frameBase64: TINY_PNG_BASE64,
				label: "Virtual Android Tablet",
				platform: "android",
				resolution: { height: 1080, width: 1920 },
				targetId: "virtual:arknights-tablet",
				uiNodes: [
					{
						bounds: { height: 90, width: 200, x: 760, y: 840 },
						enabled: true,
						interactive: true,
						label: "Start Action",
						ref: "#1",
						role: "button",
					},
					{
						bounds: { height: 50, width: 160, x: 820, y: 40 },
						enabled: true,
						interactive: false,
						label: "DP: 18",
						ref: "#2",
						role: "text",
					},
				],
			},
		];
		for (const item of seed) {
			this.states.set(item.targetId, { ...item });
		}
	}

	public setTargetState(targetId: string, patch: Partial<MockTargetState>): void {
		const existing = this.states.get(targetId);
		if (existing === undefined) return;
		this.states.set(targetId, { ...existing, ...patch });
	}

	public triggerHumanIntervention(targetId: string, reason = "physical_mouse_override"): void {
		this.setTargetState(targetId, { humanInterventionReason: reason });
	}

	public async listTargets(): Promise<readonly DeviceTargetDescriptor[]> {
		return [...this.states.values()].map((state) => ({
			...(state.activeApp === undefined ? {} : { activeApp: state.activeApp }),
			capabilities: [
				"frame.capture",
				"ui.tree",
				"pointer",
				"touch",
				"keyboard",
				"gamepad",
				"system",
				"autopilot",
			],
			label: state.label,
			platform: state.platform,
			resolution: state.resolution,
			targetId: state.targetId,
		}));
	}

	public async detectHumanActivity(targetId: string): Promise<string | undefined> {
		const state = this.states.get(targetId);
		if (state?.humanInterventionReason === undefined) return undefined;
		const reason = state.humanInterventionReason;
		delete state.humanInterventionReason;
		return reason;
	}

	public async releaseAllInputs(_targetId?: string): Promise<void> {
		this.releasedCount += 1;
	}

	public async observe(options: DeviceObserveOptions): Promise<DeviceObservationResult> {
		const state = this.states.get(options.targetId);
		if (state === undefined) throw new Error(`mock_target_not_found:${options.targetId}`);
		return {
			...(state.activeApp === undefined ? {} : { activeApp: state.activeApp }),
			capturedAtMs: Date.now(),
			...(options.includeFrame
				? {
						frame: {
							base64Data: state.frameBase64 ?? TINY_PNG_BASE64,
							height: state.resolution.height,
							mimeType: "image/png",
							somAnnotated: options.somGrid,
							width: state.resolution.width,
						},
					}
				: {}),
			resolution: state.resolution,
			targetId: state.targetId,
			...(options.includeUiTree ? { uiNodes: state.uiNodes.slice(0, options.maxUiNodes) } : {}),
		};
	}

	public async executePrimitive(targetId: string, step: DeviceActionStep): Promise<void> {
		const state = this.states.get(targetId);
		if (state === undefined) throw new Error(`mock_target_not_found:${targetId}`);
		this.executedSteps.push({ atMs: Date.now(), step, targetId });
		if (step.kind === "system" && step.action === "launch_app" && step.target !== undefined) {
			state.activeApp = { packageName: step.target, title: step.target };
		}
	}
}
