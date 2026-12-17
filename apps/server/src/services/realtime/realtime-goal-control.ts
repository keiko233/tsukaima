import type {
	GoalActionInput,
	GoalControlMode,
	GoalCreateInput,
	GoalEvent,
	GoalListInput,
	GoalRecord,
	GoalSendInput,
	GoalStartResult,
	GoalStatus,
	RealtimeToolInvokeInput,
} from "@tsukaima/contracts";
import type { AuthChain } from "@tsukaima/core";
import type { AuditEntry } from "@tsukaima/sdk";
import type { GoalCallerIdentity } from "../goals/goal-authorization.ts";
import {
	buildPendingApprovalFunctionResult,
	type RealtimeApprovalCreateInput,
	type RealtimeApprovalCreateResult,
} from "./realtime-approval-store.ts";
import {
	buildRealtimeToolErrorResult,
	realtimeErrorMessage,
	type RealtimeToolFunctionResult,
} from "./realtime-tool-result.ts";
import {
	buildStaleCallFunctionResult,
	evaluateStaleCallGate,
	type RealtimeLiveFenceReader,
	type StaleCallGatePorts,
	verifyRealtimeFenceSnapshot,
} from "./stale-call-gate.ts";

export type RealtimeGoalControlArgs = Extract<
	RealtimeToolInvokeInput["call"],
	{ readonly toolName: "realtime_goal_control" }
>["arguments"];

export type RealtimeGoalControlCall = Extract<
	RealtimeToolInvokeInput["call"],
	{ readonly toolName: "realtime_goal_control" }
>;

export interface RealtimeGoalControlInvokeInput {
	readonly audit?: ((entry: AuditEntry) => Promise<void> | void) | undefined;
	readonly call: RealtimeGoalControlCall;
	readonly createApproval: (input: RealtimeApprovalCreateInput) => RealtimeApprovalCreateResult;
	readonly fence: RealtimeToolInvokeInput["fence"];
	readonly gatePorts: StaleCallGatePorts;
	readonly goalControl: RealtimeGoalControlPort | undefined;
	readonly goalSessionFor: RealtimeGoalControlSessionProvider | undefined;
	readonly isApprovalMutexHeld: () => boolean;
	readonly liveFenceReader: RealtimeLiveFenceReader;
	readonly realtimeSessionId: string;
	readonly targetId: string;
}

export type RealtimeGoalControlExecution =
	| { readonly action: "start"; readonly objective: string }
	| {
			readonly action: "steer";
			readonly goalId: string;
			readonly message: string;
			readonly mode: GoalControlMode;
	  }
	| { readonly action: "pause"; readonly goalId: string }
	| { readonly action: "resume"; readonly goalId: string }
	| { readonly action: "stop"; readonly emergency: boolean; readonly goalId: string }
	| { readonly action: "status"; readonly goalId?: string | undefined };

export interface RealtimeGoalControlSession {
	readonly authChain: AuthChain;
	readonly caller: GoalCallerIdentity;
}

export type RealtimeGoalControlSessionProvider = (
	realtimeSessionId: string,
) => RealtimeGoalControlSession | undefined;

export interface RealtimeGoalControlPort {
	getGoal(caller: GoalCallerIdentity, goalId: string): GoalRecord;
	listGoals(caller: GoalCallerIdentity, input?: GoalListInput): readonly GoalRecord[];
	pauseGoal(caller: GoalCallerIdentity, input: GoalActionInput): Promise<GoalRecord>;
	resumeGoal(caller: GoalCallerIdentity, input: GoalActionInput): Promise<GoalRecord>;
	sendToGoal(
		caller: GoalCallerIdentity,
		input: GoalSendInput,
	): Promise<{
		readonly duplicate: boolean;
		readonly event: GoalEvent;
		readonly goal: GoalRecord;
	}>;
	startGoal(
		caller: GoalCallerIdentity,
		input: GoalCreateInput,
		options: { readonly parentAuthChain: AuthChain },
	): Promise<GoalStartResult>;
	stopGoal(caller: GoalCallerIdentity, input: GoalActionInput): Promise<GoalRecord>;
}

export interface RealtimeGoalSummary {
	readonly adapterKind: string;
	readonly goalId: string;
	readonly objective: string;
	readonly sessionId: string;
	readonly status: GoalStatus;
	readonly summary: string | null;
	readonly targetId: string | null;
	readonly title: string;
}

type PlanResult =
	| { readonly execution: RealtimeGoalControlExecution; readonly ok: true }
	| { readonly code: string; readonly ok: false; readonly reason: string };

type GoalControlOutcome =
	| {
			readonly goalId: string | undefined;
			readonly ok: true;
			readonly payload: Record<string, unknown>;
	  }
	| {
			readonly code: string;
			readonly denied: boolean;
			readonly goalId: string | undefined;
			readonly ok: false;
			readonly reason: string;
	  };

type ScopedGoalResult =
	| { readonly goal: GoalRecord; readonly ok: true }
	| {
			readonly code: string;
			readonly denied: boolean;
			readonly ok: false;
			readonly reason: string;
	  };

function invalid(code: string, reason: string): PlanResult {
	return { code, ok: false, reason };
}

export function buildRealtimeGoalControlExecution(args: RealtimeGoalControlArgs): PlanResult {
	const goalId = args.goalId?.trim();
	switch (args.action) {
		case "start": {
			const objective = args.objective?.trim();
			if (objective === undefined || objective.length === 0) {
				return invalid("GOAL_OBJECTIVE_REQUIRED", "start_requires_objective");
			}
			return { execution: { action: "start", objective }, ok: true };
		}
		case "status":
			return {
				execution: goalId === undefined ? { action: "status" } : { action: "status", goalId },
				ok: true,
			};
		case "pause":
			return goalId === undefined
				? invalid("GOAL_ID_REQUIRED", "pause_requires_goal_id")
				: { execution: { action: "pause", goalId }, ok: true };
		case "resume":
			return goalId === undefined
				? invalid("GOAL_ID_REQUIRED", "resume_requires_goal_id")
				: { execution: { action: "resume", goalId }, ok: true };
		case "stop":
			return goalId === undefined
				? invalid("GOAL_ID_REQUIRED", "stop_requires_goal_id")
				: {
						execution: {
							action: "stop",
							emergency: args.emergency === true,
							goalId,
						},
						ok: true,
					};
		case "steer": {
			const message = args.message?.trim();
			if (goalId === undefined) {
				return invalid("GOAL_ID_REQUIRED", "steer_requires_goal_id");
			}
			if (message === undefined || message.length === 0) {
				return invalid("GOAL_MESSAGE_REQUIRED", "steer_requires_message");
			}
			return {
				execution: {
					action: "steer",
					goalId,
					message,
					mode: args.mode ?? "steer",
				},
				ok: true,
			};
		}
	}
}

function summarizeGoal(goal: GoalRecord): RealtimeGoalSummary {
	return {
		adapterKind: goal.adapterKind,
		goalId: goal.id,
		objective: goal.objective.slice(0, 2_000),
		sessionId: goal.sessionId,
		status: goal.status,
		summary: goal.summary === null ? null : goal.summary.slice(0, 500),
		targetId: goal.targetId,
		title: goal.title,
	};
}

function mapGoalControlError(error: unknown): {
	readonly code: string;
	readonly denied: boolean;
	readonly reason: string;
} {
	const reason = realtimeErrorMessage(error);
	const code =
		error !== null && typeof error === "object" && "code" in error && typeof error.code === "string"
			? error.code
			: undefined;
	switch (code) {
		case "NOT_FOUND":
			return { code: "GOAL_NOT_FOUND", denied: true, reason };
		case "FORBIDDEN":
			return { code: "GOAL_CONTROL_FORBIDDEN", denied: true, reason };
		case "CONFLICT":
			return { code: "GOAL_CONTROL_CONFLICT", denied: false, reason };
		case "BAD_REQUEST":
			return { code: "GOAL_CONTROL_BAD_REQUEST", denied: false, reason };
		default:
			return { code: "GOAL_CONTROL_FAILED", denied: false, reason };
	}
}

function readScopedGoal(
	port: RealtimeGoalControlPort,
	caller: GoalCallerIdentity,
	goalId: string,
	targetId: string,
): ScopedGoalResult {
	try {
		const goal = port.getGoal(caller, goalId);
		if (goal.targetId !== targetId) {
			return {
				code: "GOAL_TARGET_MISMATCH",
				denied: true,
				ok: false,
				reason: "goal_target_does_not_match_realtime_session",
			};
		}
		return { goal, ok: true };
	} catch (error) {
		return { ok: false, ...mapGoalControlError(error) };
	}
}

async function executePlan(input: {
	readonly execution: RealtimeGoalControlExecution;
	readonly port: RealtimeGoalControlPort;
	readonly session: RealtimeGoalControlSession;
	readonly targetId: string;
}): Promise<GoalControlOutcome> {
	const { execution, port, session, targetId } = input;
	switch (execution.action) {
		case "status": {
			if (execution.goalId !== undefined) {
				const scoped = readScopedGoal(port, session.caller, execution.goalId, targetId);
				if (!scoped.ok) {
					return { ...scoped, goalId: execution.goalId };
				}
				return {
					goalId: execution.goalId,
					ok: true,
					payload: { goal: summarizeGoal(scoped.goal) },
				};
			}
			const goals = port
				.listGoals(session.caller, { limit: 20, targetId })
				.filter((goal) => goal.targetId === targetId)
				.slice(0, 20);
			return {
				goalId: undefined,
				ok: true,
				payload: { goals: goals.map(summarizeGoal), targetId },
			};
		}
		case "start": {
			const result = await port.startGoal(
				session.caller,
				{
					adapterKind: "device",
					objective: execution.objective,
					targetId,
				},
				{ parentAuthChain: session.authChain },
			);
			return {
				goalId: result.goalId,
				ok: true,
				payload: {
					created: result.created,
					goalId: result.goalId,
					notebookKey: result.notebookKey,
					sessionId: result.sessionId,
					status: result.status,
					targetId,
				},
			};
		}
		case "steer": {
			const scoped = readScopedGoal(port, session.caller, execution.goalId, targetId);
			if (!scoped.ok) return { ...scoped, goalId: execution.goalId };
			const result = await port.sendToGoal(session.caller, {
				goalId: execution.goalId,
				message: execution.message,
				mode: execution.mode,
			});
			return {
				goalId: execution.goalId,
				ok: true,
				payload: {
					duplicate: result.duplicate,
					goal: summarizeGoal(result.goal),
					goalId: execution.goalId,
					mode: execution.mode,
				},
			};
		}
		case "pause":
		case "resume":
		case "stop": {
			const scoped = readScopedGoal(port, session.caller, execution.goalId, targetId);
			if (!scoped.ok) return { ...scoped, goalId: execution.goalId };
			const goal =
				execution.action === "pause"
					? await port.pauseGoal(session.caller, { goalId: execution.goalId })
					: execution.action === "resume"
						? await port.resumeGoal(session.caller, { goalId: execution.goalId })
						: await port.stopGoal(session.caller, {
								emergency: execution.emergency,
								goalId: execution.goalId,
							});
			return {
				goalId: execution.goalId,
				ok: true,
				payload: { goal: summarizeGoal(goal), goalId: execution.goalId },
			};
		}
	}
}

async function recordGoalControlAudit(
	audit: ((entry: AuditEntry) => Promise<void> | void) | undefined,
	input: {
		readonly execution: RealtimeGoalControlExecution;
		readonly outcome: GoalControlOutcome;
		readonly realtimeSessionId: string;
		readonly targetId: string;
	},
): Promise<void> {
	if (input.execution.action === "status" || audit === undefined) return;
	const { execution, outcome } = input;
	try {
		await audit({
			action: "realtime.goal_control",
			actorKind: "user",
			payload: {
				action: execution.action,
				outcome: outcome.ok ? "ok" : outcome.code,
				realtimeSessionId: input.realtimeSessionId,
				targetId: input.targetId,
				...(execution.action === "steer" ? { mode: execution.mode } : {}),
				...(execution.action === "stop" ? { emergency: execution.emergency } : {}),
				...(outcome.goalId === undefined ? {} : { goalId: outcome.goalId }),
			},
			...(outcome.ok ? {} : { reason: outcome.reason }),
			result: outcome.ok ? "ok" : outcome.denied ? "denied" : "failed",
			targetId: outcome.goalId ?? input.targetId,
			targetKind: "goal",
		});
	} catch {
		// Audit failures must not change the Goal-control result returned to the model.
	}
}

export async function runRealtimeGoalControl(input: {
	readonly audit?: ((entry: AuditEntry) => Promise<void> | void) | undefined;
	readonly callId: string;
	readonly execution: RealtimeGoalControlExecution;
	readonly port: RealtimeGoalControlPort;
	readonly realtimeSessionId: string;
	readonly session: RealtimeGoalControlSession;
	readonly targetId: string;
}): Promise<RealtimeToolFunctionResult> {
	let outcome: GoalControlOutcome;
	try {
		outcome = await executePlan({
			execution: input.execution,
			port: input.port,
			session: input.session,
			targetId: input.targetId,
		});
	} catch (error) {
		const mapped = mapGoalControlError(error);
		outcome = {
			...mapped,
			goalId:
				"goalId" in input.execution && input.execution.goalId !== undefined
					? input.execution.goalId
					: undefined,
			ok: false,
		};
	}
	await recordGoalControlAudit(input.audit, {
		execution: input.execution,
		outcome,
		realtimeSessionId: input.realtimeSessionId,
		targetId: input.targetId,
	});
	if (!outcome.ok) {
		return buildRealtimeToolErrorResult({
			callId: input.callId,
			code: outcome.code,
			name: "realtime_goal_control",
			reason: outcome.reason,
		});
	}
	return {
		call_id: input.callId,
		event_type: "function_result",
		is_error: false,
		name: "realtime_goal_control",
		result: {
			action: input.execution.action,
			ok: true,
			...outcome.payload,
		},
	};
}

export async function invokeRealtimeGoalControl(
	input: RealtimeGoalControlInvokeInput,
): Promise<RealtimeToolFunctionResult> {
	const callId = input.fence.callId;
	const callName = input.call.toolName;
	if (input.goalControl === undefined) {
		return buildRealtimeToolErrorResult({
			callId,
			code: "GOAL_CONTROL_UNAVAILABLE",
			name: callName,
			reason: "goal_control_port_unavailable",
		});
	}
	const session = input.goalSessionFor?.(input.realtimeSessionId);
	if (session === undefined) {
		return buildRealtimeToolErrorResult({
			callId,
			code: "GOAL_CONTROL_SESSION_UNAVAILABLE",
			name: callName,
			reason: "realtime_session_authority_unavailable",
		});
	}
	const plan = buildRealtimeGoalControlExecution(input.call.arguments);
	if (!plan.ok) {
		return buildRealtimeToolErrorResult({
			callId,
			code: plan.code,
			name: callName,
			reason: plan.reason,
		});
	}
	const decision = evaluateStaleCallGate(
		{
			action: plan.execution.action,
			...(input.call.arguments.emergency === undefined
				? {}
				: { emergency: input.call.arguments.emergency }),
			fence: input.fence,
			...(input.call.arguments.mode === undefined ? {} : { mode: input.call.arguments.mode }),
			sessionId: input.realtimeSessionId,
			targetId: input.targetId,
			toolName: "realtime_goal_control",
		},
		input.gatePorts,
	);
	if (!decision.ok) {
		return buildStaleCallFunctionResult({ callId, decision, name: callName });
	}

	let lease = decision.lease;
	let leaseTransferred = false;
	try {
		if (!decision.requiresApproval) {
			if (plan.execution.action !== "status" && input.isApprovalMutexHeld()) {
				return buildStaleCallFunctionResult({
					callId,
					decision: {
						code: "APPROVAL_PENDING_MUTEX",
						reason: "approval pending for another realtime call",
					},
					name: callName,
				});
			}
			return await runRealtimeGoalControl({
				audit: input.audit,
				callId,
				execution: plan.execution,
				port: input.goalControl,
				realtimeSessionId: input.realtimeSessionId,
				session,
				targetId: input.targetId,
			});
		}

		if (lease === undefined || lease.kind !== "approval_hold") {
			return buildRealtimeToolErrorResult({
				callId,
				code: "APPROVAL_LEASE_UNAVAILABLE",
				name: callName,
				reason: "approval_hold_lease_missing",
			});
		}
		const live = input.liveFenceReader.read(input.targetId);
		if (live === undefined) {
			return buildStaleCallFunctionResult({
				callId,
				decision: { code: "APP_DRIFT_OR_BLOCKED", reason: "live_fence_unavailable" },
				name: callName,
			});
		}
		const fenceSnapshot = {
			activeAppId: live.activeAppId,
			dualFence: live.dualFence,
			focusWindowHash: live.focusWindowHash,
		};
		const drift = verifyRealtimeFenceSnapshot(fenceSnapshot, live);
		if (drift !== undefined) {
			return buildStaleCallFunctionResult({ callId, decision: drift, name: callName });
		}
		const pending = input.createApproval({
			call: input.call,
			callId,
			execution: { control: plan.execution, kind: "goal_control" },
			fenceSnapshot,
			lease,
			name: callName,
			realtimeSessionId: input.realtimeSessionId,
			riskReason: decision.reason,
			targetId: input.targetId,
		});
		if (!pending.ok) {
			return buildRealtimeToolErrorResult({
				callId,
				code: pending.code,
				name: callName,
				reason: pending.reason,
			});
		}
		leaseTransferred = true;
		return buildPendingApprovalFunctionResult(pending.approval);
	} finally {
		if (lease !== undefined && !leaseTransferred) input.gatePorts.leaseManager.release(lease);
	}
}
