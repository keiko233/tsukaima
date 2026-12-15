import type {
	DeviceActionStep,
	DeviceActiveApp,
	DeviceTargetDescriptor,
} from "@tsukaima/contracts";
import type { ToolInvocationContext } from "@tsukaima/sdk";
import type { DeviceControlConfig } from "./config.ts";

export type PolicyFenceDecision =
	| { readonly allowed: true }
	| {
			readonly allowed: false;
			readonly detail?: string;
			readonly reason:
				| "admin_required"
				| "app_not_in_allowlist"
				| "blocked_sensitive_app"
				| "human_input_yield_active"
				| "surface_denied";
	  };

function collectAppTokens(activeApp: DeviceActiveApp | undefined): readonly string[] {
	if (activeApp === undefined) return [];
	return [activeApp.appId, activeApp.packageName, activeApp.title, activeApp.windowId]
		.filter((item): item is string => typeof item === "string" && item.trim().length > 0)
		.map((item) => item.toLowerCase());
}

export function evaluateTargetAppFence(
	activeApp: DeviceActiveApp | undefined,
	config: DeviceControlConfig,
): PolicyFenceDecision {
	const tokens = collectAppTokens(activeApp);
	for (const pattern of config.blockedAppPatterns) {
		if (tokens.some((token) => token.includes(pattern))) {
			return {
				allowed: false,
				detail: pattern,
				reason: "blocked_sensitive_app",
			};
		}
	}
	if (config.defaultAllowedApps.length > 0) {
		if (tokens.length === 0) {
			return {
				allowed: false,
				detail: "active_app_unknown",
				reason: "app_not_in_allowlist",
			};
		}
		const matched = config.defaultAllowedApps.some((pattern) =>
			tokens.some((token) => token.includes(pattern)),
		);
		if (!matched) {
			return {
				allowed: false,
				detail: tokens.join(" | "),
				reason: "app_not_in_allowlist",
			};
		}
	}
	return { allowed: true };
}

export function evaluateStepIntentFence(
	steps: readonly DeviceActionStep[],
	config: DeviceControlConfig,
): PolicyFenceDecision {
	for (const step of steps) {
		if (step.kind !== "system" || step.target === undefined) continue;
		const normalized = step.target.toLowerCase();
		for (const pattern of config.blockedAppPatterns) {
			if (normalized.includes(pattern)) {
				return {
					allowed: false,
					detail: pattern,
					reason: "blocked_sensitive_app",
				};
			}
		}
		if (
			step.action === "launch_app" &&
			config.defaultAllowedApps.length > 0 &&
			!config.defaultAllowedApps.some((pattern) => normalized.includes(pattern))
		) {
			return {
				allowed: false,
				detail: step.target,
				reason: "app_not_in_allowlist",
			};
		}
	}
	return { allowed: true };
}

export function evaluateHumanYieldFence(
	target: DeviceTargetDescriptor,
	nowMs = Date.now(),
): PolicyFenceDecision {
	if (target.humanYieldUntilMs !== undefined && target.humanYieldUntilMs > nowMs) {
		return {
			allowed: false,
			detail: `${target.humanYieldUntilMs - nowMs}ms`,
			reason: "human_input_yield_active",
		};
	}
	return { allowed: true };
}

export function evaluateCallerAuthorization(
	invocation: ToolInvocationContext,
	config: DeviceControlConfig,
	elevatedIntent: boolean,
): PolicyFenceDecision {
	if (invocation.chatKind === "workspace" || invocation.taskKind === "coding") {
		return { allowed: false, reason: "surface_denied" };
	}
	if (!config.adminOnlyAct) return { allowed: true };
	const isVerifiedAdmin = invocation.chatKind === "webui" || invocation.isAdmin === true;
	if (invocation.chatKind === "group" && !isVerifiedAdmin) {
		return { allowed: false, reason: "admin_required" };
	}
	if (invocation.chatKind === "goal" && elevatedIntent && !isVerifiedAdmin) {
		return { allowed: false, reason: "admin_required" };
	}
	if (
		elevatedIntent &&
		invocation.chatKind !== undefined &&
		invocation.chatKind !== "private" &&
		!isVerifiedAdmin
	) {
		return { allowed: false, reason: "admin_required" };
	}
	return { allowed: true };
}
