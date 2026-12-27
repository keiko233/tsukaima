import type { GoalStatus } from "@tsukaima/contracts";
import type { AuditEntry } from "@tsukaima/sdk";
import {
	REALTIME_APPROVAL_TTL_MS,
	RealtimeApprovalStore,
	type PendingRealtimeApproval,
	type RealtimeApprovalCreateInput,
	type RealtimeApprovalCreateResult,
	type RealtimeApprovalDecision,
} from "./realtime-approval-store.ts";
import {
	buildRealtimeToolErrorResult,
	realtimeErrorMessage,
	type RealtimeToolFunctionResult,
} from "./realtime-tool-result.ts";
import {
	blockingGoalStatusForTarget,
	verifyRealtimeFenceSnapshot,
	type RealtimeLiveFenceReader,
	type StaleCallGateAbortCode,
	type StaleCallGateLeaseManager,
} from "./stale-call-gate.ts";

export interface RealtimeApprovalTimer {
	clearTimeout(handle: unknown): void;
	setTimeout(callback: () => void, ms: number): unknown;
}

export interface RealtimeApprovalControllerOptions {
	readonly audit?: ((entry: AuditEntry) => Promise<void> | void) | undefined;
	readonly createApprovalId?: (() => string) | undefined;
	readonly execute: (approval: PendingRealtimeApproval) => Promise<RealtimeToolFunctionResult>;
	readonly goalStatusesForTarget: (targetId: string) => readonly GoalStatus[];
	readonly leaseManager: StaleCallGateLeaseManager;
	readonly liveFenceReader: RealtimeLiveFenceReader;
	readonly now: () => number;
	readonly onPendingChanged?: (() => void) | undefined;
	readonly timer: RealtimeApprovalTimer;
}

interface VerificationFailure {
	readonly code: StaleCallGateAbortCode;
	readonly reason: string;
}

function errorInfo(result: RealtimeToolFunctionResult): {
	readonly code: string;
	readonly reason: string;
} {
	const payload =
		result.result !== null && typeof result.result === "object"
			? (result.result as Record<string, unknown>)
			: {};
	return {
		code: typeof payload.code === "string" ? payload.code : "APPROVAL_EXECUTION_FAILED",
		reason: typeof payload.reason === "string" ? payload.reason : "approval_execution_failed",
	};
}

export class RealtimeApprovalController {
	readonly #audit: RealtimeApprovalControllerOptions["audit"];
	readonly #execute: RealtimeApprovalControllerOptions["execute"];
	readonly #goalStatusesForTarget: RealtimeApprovalControllerOptions["goalStatusesForTarget"];
	readonly #leaseManager: StaleCallGateLeaseManager;
	readonly #liveFenceReader: RealtimeLiveFenceReader;
	readonly #now: () => number;
	readonly #onPendingChanged: (() => void) | undefined;
	readonly #store: RealtimeApprovalStore;
	readonly #timers = new Map<string, unknown>();
	readonly #timer: RealtimeApprovalTimer;

	constructor(options: RealtimeApprovalControllerOptions) {
		this.#audit = options.audit;
		this.#execute = options.execute;
		this.#goalStatusesForTarget = options.goalStatusesForTarget;
		this.#leaseManager = options.leaseManager;
		this.#liveFenceReader = options.liveFenceReader;
		this.#now = options.now;
		this.#onPendingChanged = options.onPendingChanged;
		this.#store = new RealtimeApprovalStore({
			createApprovalId: options.createApprovalId,
			now: options.now,
		});
		this.#timer = options.timer;
	}

	pending(): readonly PendingRealtimeApproval[] {
		return this.#store.pending();
	}

	create(input: RealtimeApprovalCreateInput): RealtimeApprovalCreateResult {
		const created = this.#store.create(input);
		if (!created.ok) return created;
		const handle = this.#timer.setTimeout(() => {
			void this.expireDue();
		}, REALTIME_APPROVAL_TTL_MS);
		this.#timers.set(created.approval.approvalId, handle);
		this.#onPendingChanged?.();
		return created;
	}

	async expireDue(): Promise<void> {
		const expired = this.#store.expireDue(this.#now());
		for (const approval of expired) {
			this.#clearTimer(approval.approvalId);
			this.#leaseManager.release(approval.lease);
			await this.#auditDecision(approval, {
				auditResult: "denied",
				code: "APPROVAL_EXPIRED",
				decision: "expired",
				reason: "approval_expired",
				actorKind: "system",
				outcome: "expired",
			});
		}
		if (expired.length > 0) this.#onPendingChanged?.();
	}

	/** Releases pending approval leases and timers when the owning realtime session stops. */
	dispose(): void {
		const hadPending = this.#store.pendingCount > 0;
		for (const approval of this.#store.pending()) {
			this.#leaseManager.release(approval.lease);
		}
		for (const handle of this.#timers.values()) {
			this.#timer.clearTimeout(handle);
		}
		this.#timers.clear();
		this.#store.clear();
		if (hadPending) this.#onPendingChanged?.();
	}

	async resolve(
		approvalId: string,
		decision: RealtimeApprovalDecision,
	): Promise<RealtimeToolFunctionResult> {
		const resolved = this.#store.resolve(approvalId, decision);
		if (!resolved.ok) {
			if (resolved.approval === undefined) {
				await this.#recordAudit({
					action: "realtime.approval.resolve",
					actorKind: "user",
					payload: {
						approvalId,
						code: "APPROVAL_NOT_FOUND",
						decision,
						outcome: "not_found",
					},
					reason: "approval_not_found",
					result: "denied",
					targetId: approvalId,
					targetKind: "realtime_approval",
				});
				return buildRealtimeToolErrorResult({
					callId: approvalId,
					code: "APPROVAL_NOT_FOUND",
					name: "realtime_approval",
					reason: "approval_not_found",
				});
			}
			const approval = resolved.approval;
			if (resolved.code === "APPROVAL_EXPIRED") {
				this.#clearTimer(approvalId);
				this.#leaseManager.release(approval.lease);
				this.#onPendingChanged?.();
				await this.#auditDecision(approval, {
					auditResult: "denied",
					code: "APPROVAL_EXPIRED",
					decision,
					reason: "approval_expired",
					actorKind: "user",
					outcome: "expired",
				});
				return buildRealtimeToolErrorResult({
					callId: approval.callId,
					code: "APPROVAL_EXPIRED",
					name: approval.name,
					reason: "approval_expired",
				});
			}
			await this.#auditDecision(approval, {
				auditResult: "denied",
				code: "APPROVAL_ALREADY_RESOLVED",
				decision,
				reason: "approval_already_resolved",
				actorKind: "user",
				outcome: "already_resolved",
			});
			return buildRealtimeToolErrorResult({
				callId: approval.callId,
				code: "APPROVAL_ALREADY_RESOLVED",
				name: approval.name,
				reason: "approval_already_resolved",
			});
		}

		const approval = resolved.approval;
		this.#clearTimer(approvalId);
		this.#onPendingChanged?.();
		try {
			if (decision === "deny") {
				await this.#auditDecision(approval, {
					auditResult: "denied",
					code: "APPROVAL_DENIED",
					decision,
					reason: "operator_denied",
					actorKind: "user",
					outcome: "denied",
				});
				return buildRealtimeToolErrorResult({
					callId: approval.callId,
					code: "APPROVAL_DENIED",
					name: approval.name,
					reason: "operator_denied",
				});
			}

			const verification = this.#verify(approval);
			if (verification !== undefined) {
				await this.#auditDecision(approval, {
					auditResult: "denied",
					code: verification.code,
					decision,
					reason: `${verification.code}:${verification.reason}`,
					actorKind: "user",
					outcome: "drift_rejected",
				});
				return buildRealtimeToolErrorResult({
					callId: approval.callId,
					code: verification.code,
					name: approval.name,
					reason: verification.reason,
				});
			}

			let result: RealtimeToolFunctionResult;
			try {
				result = await this.#execute(approval);
			} catch (error) {
				result = buildRealtimeToolErrorResult({
					callId: approval.callId,
					code: "APPROVAL_EXECUTION_FAILED",
					name: approval.name,
					reason: realtimeErrorMessage(error),
				});
			}
			if (result.is_error) {
				const failure = errorInfo(result);
				await this.#auditDecision(approval, {
					auditResult: "failed",
					code: failure.code,
					decision,
					reason: `${failure.code}:${failure.reason}`,
					actorKind: "user",
					outcome: "execution_failed",
				});
			} else {
				await this.#auditDecision(approval, {
					auditResult: "ok",
					decision,
					reason: "operator_approved",
					actorKind: "user",
					outcome: "approved",
				});
			}
			return result;
		} finally {
			this.#leaseManager.release(approval.lease);
		}
	}

	#verify(approval: PendingRealtimeApproval): VerificationFailure | undefined {
		if (approval.frameSnapshot?.privacyBlockedReason !== undefined) {
			return {
				code: "STALE_REFERENCE_FRAME",
				reason: "approval_frame_privacy_blocked",
			};
		}
		const live = this.#liveFenceReader.read(approval.targetId);
		if (live === undefined) {
			return { code: "APP_DRIFT_OR_BLOCKED", reason: "live_fence_unavailable" };
		}
		const drift = verifyRealtimeFenceSnapshot(approval.fenceSnapshot, live);
		if (drift !== undefined) return drift;
		if (approval.execution.kind === "device_act") {
			const blockingStatus = blockingGoalStatusForTarget(
				this.#goalStatusesForTarget(approval.targetId),
			);
			if (blockingStatus !== undefined) {
				return {
					code: "GOAL_ACTIVELY_OWNING_TARGET",
					reason: `target ${approval.targetId} has a ${blockingStatus} Goal`,
				};
			}
		}
		return undefined;
	}

	async #auditDecision(
		approval: PendingRealtimeApproval,
		input: {
			readonly actorKind: "system" | "user";
			readonly auditResult: "denied" | "failed" | "ok";
			readonly code?: string | undefined;
			readonly decision: RealtimeApprovalDecision | "expired";
			readonly outcome: string;
			readonly reason: string;
		},
	): Promise<void> {
		await this.#recordAudit({
			action: "realtime.approval.resolve",
			actorKind: input.actorKind,
			payload: {
				approvalId: approval.approvalId,
				callId: approval.callId,
				decision: input.decision,
				outcome: input.outcome,
				riskReason: approval.riskReason,
				toolName: approval.name,
				targetId: approval.targetId,
				realtimeSessionId: approval.realtimeSessionId,
				...(input.code === undefined ? {} : { code: input.code }),
			},
			reason: input.reason,
			result: input.auditResult,
			targetId: approval.approvalId,
			targetKind: "realtime_approval",
		});
	}

	async #recordAudit(entry: AuditEntry): Promise<void> {
		try {
			await this.#audit?.(entry);
		} catch {
			// Approval cleanup must complete even when the audit sink is unavailable.
		}
	}

	#clearTimer(approvalId: string): void {
		const handle = this.#timers.get(approvalId);
		if (handle === undefined) return;
		this.#timers.delete(approvalId);
		this.#timer.clearTimeout(handle);
	}
}
