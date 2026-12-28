import {
	DEVICE_FAST_PATH_OBSERVE_RPC,
	deviceObservationResultSchema,
	type CandidateElement,
	type DeviceObservationResult,
	type FastPathObserveRequest,
	type GoalStatus,
	type NormalizedBounds,
	type OutputCoordinateFrame,
	type RealtimeToolInvokeInput,
} from "@tsukaima/contracts";
import type { AuditEntry } from "@tsukaima/sdk";
import { buildRealtimeActionChunk, dispatchRealtimeActionChunk } from "./realtime-action-chunk.ts";
import { RealtimeApprovalController } from "./realtime-approval-controller.ts";
import {
	buildPendingApprovalFunctionResult,
	type PendingRealtimeApproval,
	type RealtimeApprovalDecision,
} from "./realtime-approval-store.ts";
import type { FrameFenceEntry } from "./frame-fence-ring.ts";
import {
	invokeRealtimeGoalControl,
	runRealtimeGoalControl,
	type RealtimeGoalControlPort,
	type RealtimeGoalControlSessionProvider,
} from "./realtime-goal-control.ts";
import {
	buildRealtimeToolErrorResult as buildToolErrorResult,
	realtimeErrorMessage as messageOf,
	type RealtimeToolFunctionResult,
} from "./realtime-tool-result.ts";
import {
	buildStaleCallFunctionResult,
	evaluateStaleCallGate,
	type RealtimeLiveFenceReader,
	type StaleCallGateFrameRing,
	type StaleCallGateLeaseManager,
	type StaleCallGatePorts,
} from "./stale-call-gate.ts";
import type { TargetExecutionLease } from "./target-execution-lease.ts";

export type { RealtimeToolFunctionResult } from "./realtime-tool-result.ts";

export const REALTIME_TOOL_HARD_CEILING_MS = 4_500;
export const REALTIME_INSPECT_RESULT_MAX_BYTES = 6 * 1024;
export const REALTIME_INSPECT_TOP_CANDIDATES = 25;
export const REALTIME_CLIENT_ZOOM_MS = 8_000;

export interface RealtimeToolBridgeFrameRing extends StaleCallGateFrameRing {
	store(entry: FrameFenceEntry): FrameFenceEntry;
}

export interface RealtimeToolBridgeLeaseManager extends StaleCallGateLeaseManager {
	isApprovalMutexHeld(): boolean;
}

export interface RealtimeToolBridgeTimer {
	clearTimeout(handle: unknown): void;
	setTimeout(callback: () => void, ms: number): unknown;
}

export interface RealtimeToolBridgeOptions {
	readonly audit?: ((entry: AuditEntry) => Promise<void> | void) | undefined;
	readonly createApprovalId?: (() => string) | undefined;
	readonly frameRing: RealtimeToolBridgeFrameRing;
	readonly goalControl?: RealtimeGoalControlPort | undefined;
	readonly goalSessionFor?: RealtimeGoalControlSessionProvider | undefined;
	readonly goalStatusesForTarget: (targetId: string) => readonly GoalStatus[];
	readonly invokeRpc: (method: string, input: unknown) => Promise<unknown>;
	readonly leaseManager: RealtimeToolBridgeLeaseManager;
	readonly liveFenceReader: RealtimeLiveFenceReader;
	readonly now?: (() => number) | undefined;
	readonly onPendingApprovalChanged?: (() => void) | undefined;
	readonly targetId: string;
	readonly timer?: RealtimeToolBridgeTimer | undefined;
}

export interface RealtimeInspectCandidate {
	readonly bbox10k: CandidateElement["bbox10k"];
	readonly id: CandidateElement["id"];
	readonly label?: string;
	readonly role?: string;
	readonly suspectRiskTags?: CandidateElement["suspectRiskTags"];
}

export interface RealtimeInspectZoom {
	readonly durationMs: typeof REALTIME_CLIENT_ZOOM_MS;
	readonly roi: NormalizedBounds;
}

export interface RealtimeInspectResetZoom {
	readonly reset: true;
}

export interface RealtimeInspectToolPayload {
	readonly activeAppId: string;
	readonly capturedAtMs: number;
	readonly candidates: readonly RealtimeInspectCandidate[];
	readonly focusWindowHash: string;
	readonly frameSeq: number;
	readonly ok: true;
	readonly targetId: string;
	readonly zoom?: RealtimeInspectZoom | RealtimeInspectResetZoom;
}

type RealtimeInspectCall = Extract<
	RealtimeToolInvokeInput["call"],
	{ readonly toolName: "realtime_device_inspect" }
>;

type RealtimeActCall = Extract<
	RealtimeToolInvokeInput["call"],
	{ readonly toolName: "realtime_device_act" }
>;

const UNAVAILABLE_DUAL_FENCE = Object.freeze({
	agentBootNonce: "0000000000000000",
	devicePreemptSeq: 0,
	runnerRunEpoch: 0,
	topologyVersion: 0,
});

const UNAVAILABLE_FOCUS_HASH = "0000000000000000";

class RealtimeToolDeadlineError extends Error {
	constructor() {
		super(`tool_call_deadline_exceeded:${REALTIME_TOOL_HARD_CEILING_MS}ms`);
		this.name = "RealtimeToolDeadlineError";
	}
}

const DEFAULT_TIMER: RealtimeToolBridgeTimer = {
	clearTimeout(handle) {
		clearTimeout(handle as ReturnType<typeof setTimeout>);
	},
	setTimeout(callback, ms) {
		const handle = setTimeout(callback, ms);
		handle.unref?.();
		return handle;
	},
};

const INSPECT_STAGES = [
	{ includeRisk: true, labelChars: 80, roleChars: 32 },
	{ includeRisk: true, labelChars: 48, roleChars: 24 },
	{ includeRisk: false, labelChars: 32, roleChars: 16 },
	{ includeRisk: false, labelChars: 16, roleChars: 12 },
	{ includeRisk: false, labelChars: 0, roleChars: 0 },
] as const;

function fallbackOutputFrame(
	targetId: string,
	observation: {
		readonly resolution: { readonly height: number; readonly width: number };
	},
	topologyVersion: number,
): OutputCoordinateFrame {
	const outputId = targetId.slice(0, 64);
	return {
		logicalInjectSize: observation.resolution,
		outputId,
		physicalCaptureSize: observation.resolution,
		scaleMilli: 1_000,
		topologyVersion,
		transformRot: 0,
	};
}

function inspectCandidate(
	candidate: CandidateElement,
	stage: (typeof INSPECT_STAGES)[number],
): RealtimeInspectCandidate {
	return {
		bbox10k: candidate.bbox10k,
		id: candidate.id,
		...(stage.labelChars > 0 && candidate.label.length > 0
			? { label: candidate.label.slice(0, stage.labelChars) }
			: {}),
		...(stage.roleChars > 0 ? { role: candidate.role.slice(0, stage.roleChars) } : {}),
		...(stage.includeRisk && candidate.suspectRiskTags.length > 0
			? { suspectRiskTags: [...candidate.suspectRiskTags] }
			: {}),
	};
}

function fallbackActiveAppId(observation: DeviceObservationResult): string {
	return (
		observation.activeApp?.packageName ??
		observation.activeApp?.appId ??
		observation.activeApp?.title ??
		"unknown"
	);
}

function buildInspectPayload(
	frame: FrameFenceEntry,
	targetId: string,
	zoom: RealtimeInspectZoom | RealtimeInspectResetZoom | undefined,
): RealtimeInspectToolPayload {
	const topCandidates = frame.resolvedCandidates.slice(0, REALTIME_INSPECT_TOP_CANDIDATES);
	const build = (candidates: readonly RealtimeInspectCandidate[]): RealtimeInspectToolPayload => ({
		activeAppId: frame.activeAppId,
		capturedAtMs: frame.capturedAtMs,
		candidates,
		focusWindowHash: frame.focusWindowHash,
		frameSeq: frame.frameSeq,
		ok: true,
		targetId,
		...(zoom === undefined ? {} : { zoom }),
	});

	for (const stage of INSPECT_STAGES) {
		const payload = build(topCandidates.map((candidate) => inspectCandidate(candidate, stage)));
		if (Buffer.byteLength(JSON.stringify(payload), "utf8") < REALTIME_INSPECT_RESULT_MAX_BYTES) {
			return payload;
		}
	}
	return build([]);
}

export class RealtimeToolBridge {
	readonly #approvals: RealtimeApprovalController;
	readonly #audit: RealtimeToolBridgeOptions["audit"];
	readonly #frameRing: RealtimeToolBridgeFrameRing;
	readonly #goalControl: RealtimeGoalControlPort | undefined;
	readonly #goalSessionFor: RealtimeGoalControlSessionProvider | undefined;
	readonly #goalStatusesForTarget: RealtimeToolBridgeOptions["goalStatusesForTarget"];
	readonly #invokeRpc: RealtimeToolBridgeOptions["invokeRpc"];
	readonly #leaseManager: RealtimeToolBridgeLeaseManager;
	readonly #liveFenceReader: RealtimeLiveFenceReader;
	readonly #now: () => number;
	readonly #targetId: string;
	readonly #timer: RealtimeToolBridgeTimer;
	#lastFrameSeq = -1;

	constructor(options: RealtimeToolBridgeOptions) {
		this.#audit = options.audit;
		this.#frameRing = options.frameRing;
		this.#goalControl = options.goalControl;
		this.#goalSessionFor = options.goalSessionFor;
		this.#goalStatusesForTarget = options.goalStatusesForTarget;
		this.#invokeRpc = options.invokeRpc;
		this.#leaseManager = options.leaseManager;
		this.#liveFenceReader = options.liveFenceReader;
		this.#now = options.now ?? Date.now;
		this.#targetId = options.targetId;
		this.#timer = options.timer ?? DEFAULT_TIMER;
		this.#approvals = new RealtimeApprovalController({
			audit: options.audit,
			createApprovalId: options.createApprovalId,
			execute: (approval) => this.#executeApprovedAction(approval),
			goalStatusesForTarget: options.goalStatusesForTarget,
			leaseManager: options.leaseManager,
			liveFenceReader: options.liveFenceReader,
			now: this.#now,
			onPendingChanged: options.onPendingApprovalChanged,
			timer: this.#timer,
		});
	}

	async invokeTool(input: RealtimeToolInvokeInput): Promise<RealtimeToolFunctionResult> {
		await this.#approvals.expireDue();
		const callId = input.fence.callId;
		if (input.call.toolName === "realtime_device_inspect") {
			return await this.#inspect(callId, input.call);
		}
		if (input.call.toolName === "realtime_device_act") {
			return await this.#act(input, input.call);
		}
		if (input.call.toolName === "realtime_goal_control") {
			return await invokeRealtimeGoalControl({
				audit: this.#audit,
				call: input.call,
				createApproval: (approval) => this.#approvals.create(approval),
				fence: input.fence,
				gatePorts: this.#gatePorts(),
				goalControl: this.#goalControl,
				goalSessionFor: this.#goalSessionFor,
				isApprovalMutexHeld: () => this.#leaseManager.isApprovalMutexHeld(),
				liveFenceReader: this.#liveFenceReader,
				realtimeSessionId: input.realtimeSessionId,
				targetId: this.#targetId,
			});
		}
		const fallbackName = (input.call as { readonly toolName: string }).toolName;
		return buildToolErrorResult({
			callId,
			code: "TOOL_NOT_IMPLEMENTED",
			name: fallbackName,
			reason: `${fallbackName}_is_not_implemented`,
		});
	}

	pendingApproval(): PendingRealtimeApproval | undefined {
		return this.#approvals.pending()[0];
	}

	dispose(): void {
		this.#approvals.dispose();
	}

	async expirePendingApprovals(): Promise<void> {
		await this.#approvals.expireDue();
	}

	async resolveApproval(
		approvalId: string,
		decision: RealtimeApprovalDecision,
	): Promise<RealtimeToolFunctionResult> {
		return await this.#approvals.resolve(approvalId, decision);
	}

	#gatePorts(): StaleCallGatePorts {
		return {
			frameRing: this.#frameRing,
			goalStatusesForTarget: this.#goalStatusesForTarget,
			leaseManager: this.#leaseManager,
			liveFenceReader: this.#liveFenceReader,
		};
	}

	async #inspect(callId: string, call: RealtimeInspectCall): Promise<RealtimeToolFunctionResult> {
		const callName = call.toolName;
		const args = call.arguments;
		const observePayload: FastPathObserveRequest = {
			targetId: this.#targetId,
			privacyFailClosed: true,
			annotateSom: true,
			includeUiTree: true,
			...(args.roi === undefined ? {} : { roi: args.roi }),
		};

		try {
			const raw = await this.#withDeadline(() =>
				this.#invokeRpc(DEVICE_FAST_PATH_OBSERVE_RPC, observePayload),
			);
			const observation = deviceObservationResultSchema.parse(raw);
			const liveFence = this.#liveFenceReader.read(this.#targetId);
			const capturedAtMs = this.#now();
			const frameSeq = this.#nextFrameSeq(observation.frameSeq);
			const outputFrame =
				observation.outputFrame ??
				fallbackOutputFrame(this.#targetId, observation, liveFence?.dualFence.topologyVersion ?? 0);

			if (observation.privacyBlockedReason !== undefined) {
				this.#frameRing.store({
					activeAppId: liveFence?.activeAppId ?? fallbackActiveAppId(observation),
					capturedAtMs,
					dualFence: liveFence?.dualFence ?? UNAVAILABLE_DUAL_FENCE,
					focusWindowHash: liveFence?.focusWindowHash ?? UNAVAILABLE_FOCUS_HASH,
					frameSeq,
					outputFrame,
					privacyBlockedReason: observation.privacyBlockedReason,
					resolvedCandidates: [],
				});
				return buildToolErrorResult({
					callId,
					code: "PRIVACY_BLOCKED",
					name: callName,
					reason: observation.privacyBlockedReason,
				});
			}
			if (liveFence === undefined) {
				return buildToolErrorResult({
					callId,
					code: "APP_DRIFT_OR_BLOCKED",
					name: callName,
					reason: "live_fence_unavailable",
				});
			}

			const stored = this.#frameRing.store({
				activeAppId: liveFence.activeAppId,
				capturedAtMs,
				dualFence: liveFence.dualFence,
				focusWindowHash: liveFence.focusWindowHash,
				frameSeq,
				outputFrame,
				resolvedCandidates: [...(observation.candidates ?? [])],
			});
			const zoom: RealtimeInspectZoom | RealtimeInspectResetZoom | undefined =
				args.roi !== undefined
					? { durationMs: REALTIME_CLIENT_ZOOM_MS, roi: args.roi }
					: args.resetZoom === true
						? { reset: true }
						: undefined;
			return {
				call_id: callId,
				event_type: "function_result",
				is_error: false,
				name: callName,
				result: buildInspectPayload(stored, this.#targetId, zoom),
			};
		} catch (error) {
			return this.#failure(callId, callName, "OBSERVE_FAILED", error);
		}
	}

	async #act(
		input: RealtimeToolInvokeInput,
		call: RealtimeActCall,
	): Promise<RealtimeToolFunctionResult> {
		const callId = input.fence.callId;
		const callName = call.toolName;
		let lease: TargetExecutionLease | undefined;
		let leaseTransferred = false;

		const operation = async (): Promise<RealtimeToolFunctionResult> => {
			const decision = evaluateStaleCallGate(
				{
					candidateIds: call.arguments.candidateIds,
					fence: input.fence,
					referenceFrameSeq: call.arguments.referenceFrameSeq,
					sessionId: input.realtimeSessionId,
					steps: call.arguments.steps,
					targetId: this.#targetId,
					toolName: "realtime_device_act",
				},
				this.#gatePorts(),
			);
			if (!decision.ok) {
				return buildStaleCallFunctionResult({ callId, decision, name: callName });
			}
			lease = decision.lease;
			const frame = decision.frame;
			if (frame === undefined) {
				return buildStaleCallFunctionResult({
					callId,
					decision: {
						code: "STALE_REFERENCE_FRAME",
						reason: "reference_frame_missing",
					},
					name: callName,
				});
			}

			const built = buildRealtimeActionChunk({
				frame,
				steps: call.arguments.steps,
			});
			if (!built.ok) {
				if (built.code === "STALE_REFERENCE_FRAME") {
					return buildStaleCallFunctionResult({
						callId,
						decision: {
							code: "STALE_REFERENCE_FRAME",
							reason: built.reason,
						},
						name: callName,
					});
				}
				return buildToolErrorResult({
					callId,
					code: built.code,
					name: callName,
					reason: built.reason,
				});
			}

			if (decision.requiresApproval) {
				if (lease === undefined || lease.kind !== "approval_hold") {
					return buildToolErrorResult({
						callId,
						code: "APPROVAL_LEASE_UNAVAILABLE",
						name: callName,
						reason: "approval_hold_lease_missing",
					});
				}
				const pending = this.#approvals.create({
					call,
					callId,
					execution: { chunk: built.chunk, kind: "device_act" },
					fenceSnapshot: {
						activeAppId: frame.activeAppId,
						dualFence: frame.dualFence,
						focusWindowHash: frame.focusWindowHash,
					},
					frameSnapshot: this.#frameRing.snapshot(frame.frameSeq) ?? frame,
					lease,
					name: callName,
					realtimeSessionId: input.realtimeSessionId,
					riskReason: decision.reason,
					targetId: this.#targetId,
				});
				if (!pending.ok) {
					return buildToolErrorResult({
						callId,
						code: pending.code,
						name: callName,
						reason: pending.reason,
					});
				}
				leaseTransferred = true;
				return buildPendingApprovalFunctionResult(pending.approval);
			}

			return await dispatchRealtimeActionChunk({
				callId,
				chunk: built.chunk,
				invokeRpc: this.#invokeRpc,
				name: callName,
				targetId: this.#targetId,
			});
		};

		try {
			return await this.#withDeadline(operation);
		} catch (error) {
			return this.#failure(callId, callName, "ACTION_DISPATCH_FAILED", error);
		} finally {
			if (lease !== undefined && !leaseTransferred) this.#leaseManager.release(lease);
		}
	}

	async #executeApprovedAction(
		approval: PendingRealtimeApproval,
	): Promise<RealtimeToolFunctionResult> {
		if (approval.execution.kind === "goal_control") {
			if (this.#goalControl === undefined) {
				return buildToolErrorResult({
					callId: approval.callId,
					code: "GOAL_CONTROL_UNAVAILABLE",
					name: approval.name,
					reason: "goal_control_port_unavailable",
				});
			}
			const session = this.#goalSessionFor?.(approval.realtimeSessionId);
			if (session === undefined) {
				return buildToolErrorResult({
					callId: approval.callId,
					code: "GOAL_CONTROL_SESSION_UNAVAILABLE",
					name: approval.name,
					reason: "realtime_session_authority_unavailable",
				});
			}
			return await runRealtimeGoalControl({
				audit: this.#audit,
				callId: approval.callId,
				execution: approval.execution.control,
				port: this.#goalControl,
				realtimeSessionId: approval.realtimeSessionId,
				session,
				targetId: approval.targetId,
			});
		}
		if (approval.execution.kind === "device_act") {
			const { chunk } = approval.execution;
			try {
				return await this.#withDeadline(() =>
					dispatchRealtimeActionChunk({
						callId: approval.callId,
						chunk,
						invokeRpc: this.#invokeRpc,
						name: approval.name,
						targetId: approval.targetId,
					}),
				);
			} catch (error) {
				return this.#failure(approval.callId, approval.name, "APPROVAL_EXECUTION_FAILED", error);
			}
		}
		return buildToolErrorResult({
			callId: approval.callId,
			code: "TOOL_NOT_IMPLEMENTED",
			name: approval.name,
			reason: "approval_execution_not_implemented",
		});
	}

	async #withDeadline<T>(operation: () => Promise<T>): Promise<T> {
		let handle: unknown;
		const timeout = new Promise<never>((_resolve, reject) => {
			handle = this.#timer.setTimeout(
				() => reject(new RealtimeToolDeadlineError()),
				REALTIME_TOOL_HARD_CEILING_MS,
			);
		});
		try {
			return await Promise.race([operation(), timeout]);
		} finally {
			if (handle !== undefined) this.#timer.clearTimeout(handle);
		}
	}

	#failure(
		callId: string,
		name: string,
		fallbackCode: string,
		error: unknown,
	): RealtimeToolFunctionResult {
		if (error instanceof RealtimeToolDeadlineError) {
			return buildToolErrorResult({
				callId,
				code: "TOOL_CALL_DEADLINE_EXCEEDED",
				name,
				reason: error.message,
			});
		}
		return buildToolErrorResult({
			callId,
			code: fallbackCode,
			name,
			reason: messageOf(error),
		});
	}

	#nextFrameSeq(reported: number | undefined): number {
		if (reported !== undefined && reported > this.#lastFrameSeq) {
			this.#lastFrameSeq = reported;
			return reported;
		}
		this.#lastFrameSeq = Math.max(0, this.#lastFrameSeq + 1);
		return this.#lastFrameSeq;
	}
}
