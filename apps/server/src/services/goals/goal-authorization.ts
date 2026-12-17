import type { AuthChain, ToolPolicyGate } from "@tsukaima/core";
import type { GoalCreateInput, GoalRecord } from "@tsukaima/contracts";

export interface GoalCallerIdentity {
	readonly chatKind?: string | undefined;
	readonly displayName?: string | undefined;
	readonly isAdmin?: boolean | undefined;
	readonly isSystem?: boolean | undefined;
	readonly platformId?: string | undefined;
	readonly sessionId?: string | undefined;
	readonly userId?: string | undefined;
}

export type GoalAuthDecision =
	| { readonly allowed: true }
	| { readonly allowed: false; readonly reason: string };

export type GoalControlAction =
	| "view"
	| "send"
	| "pause"
	| "resume"
	| "stop"
	| "takeover"
	| "emergency_stop";

export interface FrozenGoalOwnership {
	readonly originChatKind: string | null;
	readonly ownerDisplayName: string | null;
	readonly ownerIsAdmin: boolean;
	readonly ownerPlatformId: string | null;
	readonly ownerUserId: string | null;
}

export function isVerifiedGoalAdmin(caller: GoalCallerIdentity): boolean {
	// System callbacks must never escalate privileges to admin.
	if (caller.isSystem === true) return false;
	if (caller.isAdmin === false) return false;
	return caller.chatKind === "webui" || caller.isAdmin === true;
}

export function authorizeGoalCreate(
	caller: GoalCallerIdentity,
	input: GoalCreateInput,
	options?: { readonly adminOnlyDeviceGoal?: boolean | undefined },
): { readonly decision: GoalAuthDecision; readonly ownership: FrozenGoalOwnership } {
	const admin = isVerifiedGoalAdmin(caller);
	const ownership: FrozenGoalOwnership = {
		originChatKind: caller.chatKind ?? null,
		ownerDisplayName: caller.displayName ?? null,
		ownerIsAdmin: admin,
		ownerPlatformId: caller.platformId ?? null,
		ownerUserId: caller.userId ?? null,
	};

	if (caller.isSystem === true) {
		return {
			decision: { allowed: false, reason: "system_cannot_create_goal" },
			ownership,
		};
	}

	if (caller.chatKind === "workspace") {
		return {
			decision: { allowed: false, reason: "workspace_surface_denied" },
			ownership,
		};
	}

	if (caller.chatKind === "goal") {
		return {
			decision: { allowed: false, reason: "goal_surface_cannot_create_goal" },
			ownership,
		};
	}

	// A caller-chosen notebook slug could address another owner's notes, so it is admin-only.
	if (input.notebook !== undefined && !admin) {
		return {
			decision: { allowed: false, reason: "admin_required_for_explicit_notebook" },
			ownership,
		};
	}

	if (
		input.adapterKind === "device" &&
		options?.adminOnlyDeviceGoal !== false &&
		caller.chatKind === "group" &&
		!admin
	) {
		return {
			decision: { allowed: false, reason: "admin_required_for_group_device_goal" },
			ownership,
		};
	}

	return { decision: { allowed: true }, ownership };
}

export function isGoalOwner(caller: GoalCallerIdentity, goal: GoalRecord): boolean {
	if (caller.isSystem === true) return false;
	if (
		caller.userId !== undefined &&
		goal.ownerUserId !== null &&
		caller.userId === goal.ownerUserId
	) {
		return true;
	}
	if (
		caller.platformId !== undefined &&
		goal.ownerPlatformId !== null &&
		caller.platformId === goal.ownerPlatformId
	) {
		return true;
	}
	return false;
}

/**
 * Read-only access for the Goal's own parent chat when the turn has no identified sender, such as
 * the system notification turn that reports a Goal outcome. Without it the agent that was just told
 * "Goal X needs attention" cannot call goal_status / goal_list to explain why. Any turn with an
 * identified sender still has to be the owner or an admin, and control actions are never granted.
 */
export function isParentSessionObserver(caller: GoalCallerIdentity, goal: GoalRecord): boolean {
	return (
		caller.isSystem !== true &&
		caller.sessionId !== undefined &&
		goal.parentSessionId !== null &&
		caller.sessionId === goal.parentSessionId &&
		caller.platformId === undefined &&
		caller.userId === undefined
	);
}

function goalDenialContext(caller: GoalCallerIdentity, goal: GoalRecord): string {
	const callerSessionMatchesParent =
		caller.sessionId !== undefined &&
		goal.parentSessionId !== null &&
		caller.sessionId === goal.parentSessionId;
	return [
		`callerIsAdmin=${isVerifiedGoalAdmin(caller)}`,
		`callerIsGoalOwner=${isGoalOwner(caller, goal)}`,
		`callerHasIdentifiedSender=${caller.platformId !== undefined || caller.userId !== undefined}`,
		`callerSessionMatchesParent=${callerSessionMatchesParent}`,
		`callerIsSystem=${caller.isSystem === true}`,
	].join(", ");
}

function expectedGoalAccess(action: GoalControlAction): string {
	return action === "view"
		? "expected Goal owner, admin, or parent session with no identified sender for view"
		: "expected Goal owner or admin";
}

export function authorizeGoalControl(
	caller: GoalCallerIdentity,
	goal: GoalRecord,
	action: GoalControlAction,
): GoalAuthDecision {
	if (caller.isSystem === true) {
		return { allowed: false, reason: "system_cannot_escalate_control" };
	}

	const admin = isVerifiedGoalAdmin(caller);
	if (action === "emergency_stop") {
		return admin
			? { allowed: true }
			: { allowed: false, reason: "admin_required_for_emergency_stop" };
	}

	if (admin) return { allowed: true };

	if (isGoalOwner(caller, goal)) {
		return { allowed: true };
	}

	if (action === "view" && isParentSessionObserver(caller, goal)) {
		return { allowed: true };
	}

	if (goal.originChatKind === "group" || caller.chatKind === "group") {
		return {
			allowed: false,
			reason: `forbidden_group_member_cannot_control_goal (${goalDenialContext(caller, goal)}; ${expectedGoalAccess(action)})`,
		};
	}

	return {
		allowed: false,
		reason: `forbidden_not_goal_owner (${goalDenialContext(caller, goal)}; ${expectedGoalAccess(action)})`,
	};
}

/**
 * Explains why a goal_list result may be empty without exposing platform identifiers.
 */
export function describeGoalListDenial(
	caller: GoalCallerIdentity,
	input?: { readonly parentSessionId?: string | undefined },
): string | undefined {
	if (isVerifiedGoalAdmin(caller)) return undefined;
	const callerHasIdentifiedSender = caller.platformId !== undefined || caller.userId !== undefined;
	const callerSessionMatchesParent =
		caller.sessionId !== undefined && input?.parentSessionId !== undefined
			? caller.sessionId === input.parentSessionId
			: undefined;
	const details = [
		"callerIsAdmin=false",
		`callerHasIdentifiedSender=${callerHasIdentifiedSender}`,
		...(callerSessionMatchesParent === undefined
			? []
			: [`callerSessionMatchesParent=${callerSessionMatchesParent}`]),
		...(caller.isSystem === true ? ["callerIsSystem=true"] : []),
	];
	return `no visible Goals for this caller (${details.join(", ")}); Goals are visible to their owner, an admin, or the parent session when the turn has no identified sender`;
}

export function verifyGoalCapabilities(
	goal: GoalRecord,
	activeCapabilities: ReadonlySet<string>,
): GoalAuthDecision {
	for (const cap of goal.allowedCapabilities) {
		if (!activeCapabilities.has(cap)) {
			return { allowed: false, reason: `capability_revoked:${cap}` };
		}
	}
	return { allowed: true };
}

/**
 * Evaluates Goal create/control actions through ToolPolicyGate using a bound AuthChain,
 * enforcing surface isolation (Goal/Coding cannot create new Goals), tainting, and audit.
 */
export async function authorizeGoalActionWithChain(input: {
	readonly chain: AuthChain;
	readonly gate: ToolPolicyGate;
	readonly action: "create" | "control" | "emergency_stop";
	readonly toolName?: string | undefined;
}): Promise<GoalAuthDecision> {
	const requiredCapabilities =
		input.action === "create" ? (["goal.create"] as const) : (["goal.control"] as const);
	const decision = await input.gate.evaluate({
		chain: input.chain,
		toolName: input.toolName ?? `goal_${input.action}`,
		action: input.action,
		args: {},
		requiredCapabilities,
		requiresAdmin: input.action === "emergency_stop",
	});
	return decision.allowed
		? { allowed: true }
		: { allowed: false, reason: decision.reason ?? decision.code };
}
