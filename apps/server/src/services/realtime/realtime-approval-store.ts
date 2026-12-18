import type { ActionChunk, DualFenceToken, RealtimeToolInvokeInput } from "@tsukaima/contracts";
import type { FrameFenceEntry } from "./frame-fence-ring.ts";
import type { RealtimeGoalControlExecution } from "./realtime-goal-control.ts";
import type { TargetExecutionLease } from "./target-execution-lease.ts";
import type { RealtimeToolFunctionResult } from "./realtime-tool-result.ts";

export const REALTIME_APPROVAL_TTL_MS = 15_000;
export const REALTIME_APPROVAL_MAX_PENDING = 1;
export const REALTIME_APPROVAL_AWAITING_STATUS = "awaiting_operator_ui_approval" as const;

export type RealtimeApprovalDecision = "approve" | "deny";
export type RealtimeApprovalOutcome = "approved" | "denied" | "expired";

export interface RealtimeApprovalFenceSnapshot {
	readonly activeAppId: string;
	readonly dualFence: DualFenceToken;
	readonly focusWindowHash: string;
}

export interface RealtimeDeviceActApprovalExecution {
	readonly chunk: ActionChunk;
	readonly kind: "device_act";
}

export interface RealtimeGoalControlApprovalExecution {
	readonly control: RealtimeGoalControlExecution;
	readonly kind: "goal_control";
}

export type RealtimeApprovalExecution =
	| RealtimeDeviceActApprovalExecution
	| RealtimeGoalControlApprovalExecution;

export interface PendingRealtimeApproval {
	readonly approvalId: string;
	readonly call: RealtimeToolInvokeInput["call"];
	readonly callId: string;
	readonly createdAtMs: number;
	readonly execution: RealtimeApprovalExecution;
	readonly expiresAtMs: number;
	readonly fenceSnapshot: RealtimeApprovalFenceSnapshot;
	readonly frameSnapshot?: FrameFenceEntry | undefined;
	readonly lease: TargetExecutionLease;
	readonly name: RealtimeToolInvokeInput["call"]["toolName"];
	readonly realtimeSessionId: string;
	readonly riskReason: string;
	readonly targetId: string;
}

export interface RealtimeApprovalCreateInput {
	readonly call: RealtimeToolInvokeInput["call"];
	readonly callId: string;
	readonly execution: RealtimeApprovalExecution;
	readonly fenceSnapshot: RealtimeApprovalFenceSnapshot;
	readonly frameSnapshot?: FrameFenceEntry | undefined;
	readonly lease: TargetExecutionLease;
	readonly name: RealtimeToolInvokeInput["call"]["toolName"];
	readonly realtimeSessionId: string;
	readonly riskReason: string;
	readonly targetId: string;
}

export type RealtimeApprovalCreateResult =
	| { readonly approval: PendingRealtimeApproval; readonly ok: true }
	| { readonly code: "APPROVAL_PENDING_MUTEX"; readonly ok: false; readonly reason: string };

export type RealtimeApprovalResolveResult =
	| {
			readonly approval: PendingRealtimeApproval;
			readonly decision: RealtimeApprovalDecision;
			readonly ok: true;
	  }
	| {
			readonly approval: PendingRealtimeApproval | undefined;
			readonly code: "APPROVAL_ALREADY_RESOLVED" | "APPROVAL_EXPIRED" | "APPROVAL_NOT_FOUND";
			readonly ok: false;
			readonly previousOutcome: RealtimeApprovalOutcome | undefined;
	  };

export interface RealtimeApprovalStoreOptions {
	readonly createApprovalId?: (() => string) | undefined;
	readonly now?: (() => number) | undefined;
}

export function buildPendingApprovalFunctionResult(
	approval: Pick<PendingRealtimeApproval, "approvalId" | "callId" | "name">,
): RealtimeToolFunctionResult {
	return {
		call_id: approval.callId,
		event_type: "function_result",
		is_error: false,
		name: approval.name,
		result: {
			ok: false,
			pendingConfirmation: true,
			approvalId: approval.approvalId,
			status: REALTIME_APPROVAL_AWAITING_STATUS,
		},
	};
}

interface SettledApproval {
	readonly approval: PendingRealtimeApproval;
	readonly outcome: RealtimeApprovalOutcome;
	readonly settledAtMs: number;
}

const SETTLED_RETENTION_MS = 60_000;
const SETTLED_CAPACITY = 64;

function deepFreeze<T>(value: T, seen = new WeakSet<object>()): T {
	if (value === null || typeof value !== "object" || seen.has(value)) return value;
	seen.add(value);
	for (const nested of Object.values(value)) deepFreeze(nested, seen);
	return Object.freeze(value);
}

function freezeClone<T>(value: T): T {
	return deepFreeze(structuredClone(value));
}

let approvalSequence = 0;

function defaultApprovalId(): string {
	approvalSequence += 1;
	return `approval_${crypto.randomUUID()}_${approvalSequence}`;
}

export class RealtimeApprovalStore {
	readonly #createApprovalId: () => string;
	readonly #now: () => number;
	readonly #pending = new Map<string, PendingRealtimeApproval>();
	readonly #settled = new Map<string, SettledApproval>();

	constructor(options: RealtimeApprovalStoreOptions = {}) {
		this.#createApprovalId = options.createApprovalId ?? defaultApprovalId;
		this.#now = options.now ?? Date.now;
	}

	get pendingCount(): number {
		return this.#pending.size;
	}

	create(input: RealtimeApprovalCreateInput): RealtimeApprovalCreateResult {
		if (this.#pending.size >= REALTIME_APPROVAL_MAX_PENDING) {
			return {
				code: "APPROVAL_PENDING_MUTEX",
				ok: false,
				reason: "an operator approval is already pending",
			};
		}
		const nowMs = this.#now();
		const approval: PendingRealtimeApproval = deepFreeze({
			approvalId: this.#uniqueApprovalId(),
			call: freezeClone(input.call),
			callId: input.callId,
			createdAtMs: nowMs,
			execution: freezeClone(input.execution),
			expiresAtMs: nowMs + REALTIME_APPROVAL_TTL_MS,
			fenceSnapshot: freezeClone(input.fenceSnapshot),
			...(input.frameSnapshot === undefined
				? {}
				: { frameSnapshot: freezeClone(input.frameSnapshot) }),
			lease: input.lease,
			name: input.name,
			realtimeSessionId: input.realtimeSessionId,
			riskReason: input.riskReason,
			targetId: input.targetId,
		});
		this.#pending.set(approval.approvalId, approval);
		return { approval, ok: true };
	}

	pending(): readonly PendingRealtimeApproval[] {
		return [...this.#pending.values()];
	}

	resolve(approvalId: string, decision: RealtimeApprovalDecision): RealtimeApprovalResolveResult {
		const nowMs = this.#now();
		this.#purgeSettled(nowMs);
		const approval = this.#pending.get(approvalId);
		if (approval !== undefined) {
			this.#pending.delete(approvalId);
			if (nowMs >= approval.expiresAtMs) {
				this.#settle(approval, "expired", nowMs);
				return {
					approval,
					code: "APPROVAL_EXPIRED",
					ok: false,
					previousOutcome: "expired",
				};
			}
			const outcome: RealtimeApprovalOutcome = decision === "approve" ? "approved" : "denied";
			this.#settle(approval, outcome, nowMs);
			return { approval, decision, ok: true };
		}
		const settled = this.#settled.get(approvalId);
		if (settled !== undefined) {
			return {
				approval: settled.approval,
				code: "APPROVAL_ALREADY_RESOLVED",
				ok: false,
				previousOutcome: settled.outcome,
			};
		}
		return {
			approval: undefined,
			code: "APPROVAL_NOT_FOUND",
			ok: false,
			previousOutcome: undefined,
		};
	}

	expireDue(nowMs = this.#now()): readonly PendingRealtimeApproval[] {
		this.#purgeSettled(nowMs);
		const expired: PendingRealtimeApproval[] = [];
		for (const [approvalId, approval] of this.#pending) {
			if (nowMs < approval.expiresAtMs) continue;
			this.#pending.delete(approvalId);
			this.#settle(approval, "expired", nowMs);
			expired.push(approval);
		}
		return expired;
	}

	clear(): void {
		this.#pending.clear();
		this.#settled.clear();
	}

	#settle(
		approval: PendingRealtimeApproval,
		outcome: RealtimeApprovalOutcome,
		settledAtMs: number,
	): void {
		this.#settled.delete(approval.approvalId);
		this.#settled.set(approval.approvalId, { approval, outcome, settledAtMs });
		while (this.#settled.size > SETTLED_CAPACITY) {
			const oldest = this.#settled.keys().next().value;
			if (oldest === undefined) break;
			this.#settled.delete(oldest);
		}
	}

	#purgeSettled(nowMs: number): void {
		for (const [approvalId, settled] of this.#settled) {
			if (nowMs - settled.settledAtMs > SETTLED_RETENTION_MS) {
				this.#settled.delete(approvalId);
			}
		}
	}

	#uniqueApprovalId(): string {
		let approvalId = this.#createApprovalId().trim().slice(0, 128);
		if (approvalId.length === 0) approvalId = defaultApprovalId();
		while (this.#pending.has(approvalId) || this.#settled.has(approvalId)) {
			approvalId = `${approvalId.slice(0, 100)}_${++approvalSequence}`;
		}
		return approvalId;
	}
}
