import type { GoalRecord } from "@tsukaima/contracts";
import { parseAuthChainSnapshot } from "@tsukaima/core";
import type { TurnAuthTracker } from "./turn-auth-tracker.ts";

export const GOAL_DEVICE_SHELL_DENIED_TOOLS = ["device_exec", "device-control.exec"] as const;

export interface GoalAuthChainShellPolicy {
	readonly allowDeviceShell: boolean;
	readonly denyDeviceShell: boolean;
}

export function isGoalDeviceShellTool(toolName: string | undefined): boolean {
	return toolName === "device_exec" || toolName === "device-control.exec";
}

/**
 * Reads the persisted Goal AuthChainSnapshot for shell access. Legacy rows without a snapshot
 * keep their existing behavior; a non-empty malformed snapshot fails closed.
 */
export function inspectGoalAuthChainShell(
	authChainSnapshotJson: GoalRecord["authChainSnapshotJson"],
): GoalAuthChainShellPolicy {
	if (
		authChainSnapshotJson === null ||
		authChainSnapshotJson === undefined ||
		authChainSnapshotJson.trim().length === 0
	) {
		return { allowDeviceShell: true, denyDeviceShell: false };
	}
	const snapshot = parseAuthChainSnapshot(authChainSnapshotJson);
	if (snapshot === undefined) {
		return { allowDeviceShell: false, denyDeviceShell: true };
	}
	const denied = new Set([...snapshot.deniedCapabilities, ...snapshot.deniedTools]);
	const denyDeviceShell =
		denied.has("device.shell") || denied.has("device_exec") || denied.has("device-control.exec");
	return { allowDeviceShell: !denyDeviceShell, denyDeviceShell };
}

/**
 * Freezes the Goal owner principal and applies its session tool policy. Shell-denied Goals strip
 * `device_exec` / `device-control.exec` in the same host write so goal surface omissions are kept.
 */
export function createGoalSessionAuthHandler(deps: {
	readonly turnAuth: TurnAuthTracker;
}): (goal: GoalRecord) => Promise<void> {
	return async (goal) => {
		const shellPolicy = inspectGoalAuthChainShell(goal.authChainSnapshotJson);
		deps.turnAuth.registerGoalPrincipal(goal.durableConversationId, {
			allowDeviceShell: shellPolicy.allowDeviceShell,
			isAdmin: goal.ownerIsAdmin,
			senderId: goal.ownerPlatformId ?? goal.ownerUserId,
		});
		await deps.turnAuth.applySessionToolPolicy(goal.durableConversationId, {
			capabilities: goal.allowedCapabilities,
			...(shellPolicy.denyDeviceShell ? { extraRemovedTools: GOAL_DEVICE_SHELL_DENIED_TOOLS } : {}),
		});
	};
}
